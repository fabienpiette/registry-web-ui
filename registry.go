package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Media types understood by the UI.
const (
	mtDockerManifest = "application/vnd.docker.distribution.manifest.v2+json"
	mtDockerList     = "application/vnd.docker.distribution.manifest.list.v2+json"
	mtOCIManifest    = "application/vnd.oci.image.manifest.v1+json"
	mtOCIIndex       = "application/vnd.oci.image.index.v1+json"
)

var manifestAccept = []string{mtOCIIndex, mtDockerList, mtOCIManifest, mtDockerManifest}

// RegistryError is an error returned by the registry, with its HTTP status.
type RegistryError struct {
	Status  int
	Code    string
	Message string
}

func (e *RegistryError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("registry: %s (%s)", e.Message, e.Code)
	}
	return fmt.Sprintf("registry: HTTP %d %s", e.Status, e.Message)
}

// Client talks to a Docker Registry HTTP API V2 (distribution).
// It supports anonymous access, HTTP Basic auth and the Bearer token flow.
type Client struct {
	base     *url.URL
	username string
	password string
	http     *http.Client

	mu     sync.Mutex
	tokens map[string]string // scope -> bearer token
}

func NewClient(base *url.URL, username, password string, insecure bool) *Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if insecure {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // opt-in for self-signed registries
	}
	return &Client{
		base:     base,
		username: username,
		password: password,
		http:     &http.Client{Transport: tr, Timeout: 60 * time.Second},
		tokens:   map[string]string{},
	}
}

func scopeFor(method, path string) string {
	if path == "/v2/_catalog" {
		return "registry:catalog:*"
	}
	rest := strings.TrimPrefix(path, "/v2/")
	for _, sep := range []string{"/manifests/", "/tags/", "/blobs/"} {
		if i := strings.LastIndex(rest, sep); i > 0 {
			action := "pull"
			if method == http.MethodDelete {
				action = "delete"
			}
			return "repository:" + rest[:i] + ":" + action
		}
	}
	return ""
}

// do performs a request against the registry, handling authentication.
func (c *Client) do(ctx context.Context, method, path string, query url.Values, accept []string) (*http.Response, error) {
	u := *c.base
	u.Path = strings.TrimSuffix(c.base.Path, "/") + path
	u.RawQuery = query.Encode()
	scope := scopeFor(method, path)

	send := func() (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, method, u.String(), nil)
		if err != nil {
			return nil, err
		}
		for _, a := range accept {
			req.Header.Add("Accept", a)
		}
		c.mu.Lock()
		tok := c.tokens[scope]
		c.mu.Unlock()
		switch {
		case tok != "":
			req.Header.Set("Authorization", "Bearer "+tok)
		case c.username != "":
			req.SetBasicAuth(c.username, c.password)
		}
		return c.http.Do(req)
	}

	resp, err := send()
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusUnauthorized {
		return resp, nil
	}
	challenge := resp.Header.Get("WWW-Authenticate")
	if !strings.HasPrefix(strings.ToLower(challenge), "bearer ") {
		return resp, nil
	}
	drain(resp)
	params := parseChallenge(challenge[len("bearer "):])
	if params["scope"] == "" {
		params["scope"] = scope
	}
	tok, err := c.fetchToken(ctx, params)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.tokens[scope] = tok
	c.mu.Unlock()
	return send()
}

func (c *Client) fetchToken(ctx context.Context, params map[string]string) (string, error) {
	realm, err := url.Parse(params["realm"])
	if err != nil || params["realm"] == "" {
		return "", fmt.Errorf("invalid bearer realm %q", params["realm"])
	}
	q := realm.Query()
	if s := params["service"]; s != "" {
		q.Set("service", s)
	}
	for _, s := range strings.Fields(params["scope"]) {
		q.Add("scope", s)
	}
	realm.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, realm.String(), nil)
	if err != nil {
		return "", err
	}
	if c.username != "" {
		req.SetBasicAuth(c.username, c.password)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return "", err
	}
	defer drain(resp)
	if resp.StatusCode != http.StatusOK {
		return "", &RegistryError{Status: http.StatusUnauthorized, Code: "UNAUTHORIZED", Message: fmt.Sprintf("token endpoint returned HTTP %d", resp.StatusCode)}
	}
	var body struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return "", err
	}
	if body.Token != "" {
		return body.Token, nil
	}
	return body.AccessToken, nil
}

// parseChallenge parses `realm="...",service="...",scope="a,b"`.
func parseChallenge(s string) map[string]string {
	out := map[string]string{}
	for len(s) > 0 {
		s = strings.TrimLeft(s, " ,")
		eq := strings.IndexByte(s, '=')
		if eq < 0 {
			break
		}
		key := strings.ToLower(strings.TrimSpace(s[:eq]))
		s = s[eq+1:]
		var val string
		if strings.HasPrefix(s, `"`) {
			s = s[1:]
			var b strings.Builder
			for len(s) > 0 && s[0] != '"' {
				if s[0] == '\\' && len(s) > 1 {
					s = s[1:]
				}
				b.WriteByte(s[0])
				s = s[1:]
			}
			s = strings.TrimPrefix(s, `"`)
			val = b.String()
		} else {
			end := strings.IndexByte(s, ',')
			if end < 0 {
				end = len(s)
			}
			val, s = strings.TrimSpace(s[:end]), s[end:]
		}
		out[key] = val
	}
	return out
}

func drain(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	_ = resp.Body.Close()
}

func errorFrom(resp *http.Response) error {
	defer drain(resp)
	var body struct {
		Errors []struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"errors"`
	}
	re := &RegistryError{Status: resp.StatusCode, Message: http.StatusText(resp.StatusCode)}
	if json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&body) == nil && len(body.Errors) > 0 {
		re.Code = body.Errors[0].Code
		re.Message = body.Errors[0].Message
	}
	return re
}

func (c *Client) getJSON(ctx context.Context, path string, query url.Values, accept []string, v any) (*http.Response, error) {
	resp, err := c.do(ctx, http.MethodGet, path, query, accept)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errorFrom(resp)
	}
	defer drain(resp)
	return resp, json.NewDecoder(io.LimitReader(resp.Body, 32<<20)).Decode(v)
}

// Ping checks that the registry answers on /v2/.
func (c *Client) Ping(ctx context.Context) error {
	resp, err := c.do(ctx, http.MethodGet, "/v2/", nil, nil)
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return errorFrom(resp)
	}
	drain(resp)
	return nil
}

// nextLink extracts the `n` and `last` query parameters from an RFC 5988 Link header.
func nextLink(h string) url.Values {
	if h == "" {
		return nil
	}
	start, end := strings.IndexByte(h, '<'), strings.IndexByte(h, '>')
	if start < 0 || end <= start {
		return nil
	}
	u, err := url.Parse(h[start+1 : end])
	if err != nil {
		return nil
	}
	return u.Query()
}

// Catalog lists all repositories, following pagination.
func (c *Client) Catalog(ctx context.Context) ([]string, error) {
	repos := []string{}
	q := url.Values{"n": {"1000"}}
	for page := 0; q != nil && page < 1000; page++ {
		var body struct {
			Repositories []string `json:"repositories"`
		}
		resp, err := c.getJSON(ctx, "/v2/_catalog", q, nil, &body)
		if err != nil {
			return nil, err
		}
		repos = append(repos, body.Repositories...)
		q = nextLink(resp.Header.Get("Link"))
	}
	return repos, nil
}

// Tags lists all tags of a repository. A repository whose tags were all
// deleted returns an empty list.
func (c *Client) Tags(ctx context.Context, repo string) ([]string, error) {
	tags := []string{}
	q := url.Values{"n": {"1000"}}
	for page := 0; q != nil && page < 1000; page++ {
		var body struct {
			Tags []string `json:"tags"`
		}
		resp, err := c.getJSON(ctx, "/v2/"+repo+"/tags/list", q, nil, &body)
		if err != nil {
			var re *RegistryError
			if errors.As(err, &re) && re.Status == http.StatusNotFound && page == 0 {
				return tags, nil
			}
			return nil, err
		}
		tags = append(tags, body.Tags...)
		q = nextLink(resp.Header.Get("Link"))
	}
	return tags, nil
}

type Platform struct {
	Architecture string `json:"architecture"`
	OS           string `json:"os"`
	Variant      string `json:"variant,omitempty"`
}

type Descriptor struct {
	MediaType   string            `json:"mediaType"`
	Digest      string            `json:"digest"`
	Size        int64             `json:"size"`
	Platform    *Platform         `json:"platform,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

type Manifest struct {
	SchemaVersion int               `json:"schemaVersion"`
	MediaType     string            `json:"mediaType"`
	Config        Descriptor        `json:"config"`
	Layers        []Descriptor      `json:"layers"`
	Manifests     []Descriptor      `json:"manifests"`
	Annotations   map[string]string `json:"annotations,omitempty"`
}

func (m *Manifest) IsIndex() bool {
	return m.MediaType == mtOCIIndex || m.MediaType == mtDockerList || (m.MediaType == "" && len(m.Manifests) > 0)
}

// Manifest fetches a manifest by tag or digest. It returns the manifest, its
// digest and its media type.
func (c *Client) Manifest(ctx context.Context, repo, ref string) (*Manifest, string, error) {
	var m Manifest
	resp, err := c.getJSON(ctx, "/v2/"+repo+"/manifests/"+ref, nil, manifestAccept, &m)
	if err != nil {
		return nil, "", err
	}
	if m.MediaType == "" {
		m.MediaType = strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0])
	}
	if m.SchemaVersion == 1 {
		return nil, "", &RegistryError{Status: http.StatusUnprocessableEntity, Code: "UNSUPPORTED", Message: "schema1 manifests are not supported"}
	}
	digest := resp.Header.Get("Docker-Content-Digest")
	if digest == "" && strings.HasPrefix(ref, "sha256:") {
		digest = ref
	}
	return &m, digest, nil
}

// ResolveDigest returns the content digest a tag points to.
func (c *Client) ResolveDigest(ctx context.Context, repo, ref string) (string, error) {
	if strings.Contains(ref, ":") {
		return ref, nil
	}
	resp, err := c.do(ctx, http.MethodHead, "/v2/"+repo+"/manifests/"+ref, nil, manifestAccept)
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		drain(resp)
		return "", &RegistryError{Status: resp.StatusCode, Code: "MANIFEST_UNKNOWN", Message: "manifest unknown"}
	}
	drain(resp)
	d := resp.Header.Get("Docker-Content-Digest")
	if d == "" {
		// Fall back to a GET: some proxies strip the header on HEAD.
		_, d, err = c.Manifest(ctx, repo, ref)
		if err != nil {
			return "", err
		}
	}
	if d == "" {
		return "", errors.New("registry did not return a content digest")
	}
	return d, nil
}

// DeleteManifest deletes a manifest by digest.
func (c *Client) DeleteManifest(ctx context.Context, repo, digest string) error {
	resp, err := c.do(ctx, http.MethodDelete, "/v2/"+repo+"/manifests/"+digest, nil, nil)
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusAccepted && resp.StatusCode != http.StatusOK {
		return errorFrom(resp)
	}
	drain(resp)
	return nil
}

type ImageConfig struct {
	Created      string `json:"created"`
	Architecture string `json:"architecture"`
	OS           string `json:"os"`
	Variant      string `json:"variant,omitempty"`
	Author       string `json:"author,omitempty"`
	Config       struct {
		User         string              `json:"User,omitempty"`
		Env          []string            `json:"Env,omitempty"`
		Entrypoint   []string            `json:"Entrypoint,omitempty"`
		Cmd          []string            `json:"Cmd,omitempty"`
		WorkingDir   string              `json:"WorkingDir,omitempty"`
		ExposedPorts map[string]struct{} `json:"ExposedPorts,omitempty"`
		Volumes      map[string]struct{} `json:"Volumes,omitempty"`
		Labels       map[string]string   `json:"Labels,omitempty"`
	} `json:"config"`
	History []struct {
		Created    string `json:"created,omitempty"`
		CreatedBy  string `json:"created_by,omitempty"`
		Comment    string `json:"comment,omitempty"`
		EmptyLayer bool   `json:"empty_layer,omitempty"`
	} `json:"history,omitempty"`
}

// Config fetches the image configuration blob.
func (c *Client) Config(ctx context.Context, repo, digest string) (*ImageConfig, error) {
	var cfg ImageConfig
	if _, err := c.getJSON(ctx, "/v2/"+repo+"/blobs/"+digest, nil, nil, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}
