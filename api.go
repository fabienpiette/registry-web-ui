package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"regexp"
	"sync"
	"time"
)

var (
	repoRe   = regexp.MustCompile(`^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*)*$`)
	tagRe    = regexp.MustCompile(`^[\w][\w.-]{0,127}$`)
	digestRe = regexp.MustCompile(`^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[a-zA-Z0-9=_-]+$`)
)

type API struct {
	reg      *Client
	cfg      Config
	cacheMu  sync.Mutex
	cfgCache map[string]*ImageConfig // config blobs are immutable: cache by digest
}

func NewAPI(reg *Client, cfg Config) *API {
	return &API{reg: reg, cfg: cfg, cfgCache: map[string]*ImageConfig{}}
}

func (a *API) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/info", a.info)
	mux.HandleFunc("GET /api/repositories", a.repositories)
	mux.HandleFunc("GET /api/tags", a.tags)
	mux.HandleFunc("GET /api/manifest", a.manifest)
	mux.HandleFunc("DELETE /api/manifest", a.deleteManifest)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, err error) {
	status, code, msg := http.StatusBadGateway, "REGISTRY_UNREACHABLE", err.Error()
	var re *RegistryError
	if errors.As(err, &re) {
		status, code, msg = re.Status, re.Code, re.Message
		if status < 400 {
			status = http.StatusBadGateway
		}
	}
	if status >= 500 {
		log.Printf("error: %v", err)
	}
	writeJSON(w, status, map[string]string{"error": msg, "code": code})
}

func badRequest(w http.ResponseWriter, msg string) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": msg, "code": "BAD_REQUEST"})
}

func (a *API) params(w http.ResponseWriter, r *http.Request, needRef bool) (repo, ref string, ok bool) {
	repo, ref = r.URL.Query().Get("repo"), r.URL.Query().Get("ref")
	if !repoRe.MatchString(repo) || len(repo) > 255 {
		badRequest(w, "invalid repository name")
		return "", "", false
	}
	if needRef && !tagRe.MatchString(ref) && !digestRe.MatchString(ref) {
		badRequest(w, "invalid tag or digest")
		return "", "", false
	}
	return repo, ref, true
}

func (a *API) info(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	out := map[string]any{
		"registryHost": a.cfg.PublicHost,
		"readOnly":     a.cfg.ReadOnly,
		"version":      version,
		"reachable":    true,
	}
	if err := a.reg.Ping(ctx); err != nil {
		out["reachable"] = false
		out["error"] = err.Error()
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *API) repositories(w http.ResponseWriter, r *http.Request) {
	repos, err := a.reg.Catalog(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"repositories": repos})
}

func (a *API) tags(w http.ResponseWriter, r *http.Request) {
	repo, _, ok := a.params(w, r, false)
	if !ok {
		return
	}
	tags, err := a.reg.Tags(r.Context(), repo)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"name": repo, "tags": tags})
}

type PlatformImage struct {
	Platform
	Digest    string `json:"digest"`
	MediaType string `json:"mediaType"`
	Size      int64  `json:"size"`
	Created   string `json:"created,omitempty"`
}

type ManifestInfo struct {
	Repository  string            `json:"repository"`
	Reference   string            `json:"reference"`
	Digest      string            `json:"digest"`
	MediaType   string            `json:"mediaType"`
	Index       bool              `json:"index"`
	Size        int64             `json:"size"`
	Created     string            `json:"created,omitempty"`
	Platforms   []PlatformImage   `json:"platforms"`
	Layers      []Descriptor      `json:"layers,omitempty"`
	Config      *ImageConfig      `json:"config,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

func (a *API) config(ctx context.Context, repo, digest string) (*ImageConfig, error) {
	a.cacheMu.Lock()
	cfg, ok := a.cfgCache[digest]
	a.cacheMu.Unlock()
	if ok {
		return cfg, nil
	}
	cfg, err := a.reg.Config(ctx, repo, digest)
	if err != nil {
		return nil, err
	}
	a.cacheMu.Lock()
	if len(a.cfgCache) > 5000 {
		a.cfgCache = map[string]*ImageConfig{}
	}
	a.cfgCache[digest] = cfg
	a.cacheMu.Unlock()
	return cfg, nil
}

func imageSize(m *Manifest) int64 {
	s := m.Config.Size
	for _, l := range m.Layers {
		s += l.Size
	}
	return s
}

func isAttestation(d Descriptor) bool {
	if d.Annotations["vnd.docker.reference.type"] == "attestation-manifest" {
		return true
	}
	return d.Platform != nil && d.Platform.OS == "unknown" && d.Platform.Architecture == "unknown"
}

func (a *API) manifest(w http.ResponseWriter, r *http.Request) {
	repo, ref, ok := a.params(w, r, true)
	if !ok {
		return
	}
	ctx := r.Context()
	m, digest, err := a.reg.Manifest(ctx, repo, ref)
	if err != nil {
		writeError(w, err)
		return
	}
	info := ManifestInfo{
		Repository:  repo,
		Reference:   ref,
		Digest:      digest,
		MediaType:   m.MediaType,
		Index:       m.IsIndex(),
		Platforms:   []PlatformImage{},
		Annotations: m.Annotations,
	}

	if !info.Index {
		info.Size = imageSize(m)
		info.Layers = m.Layers
		if cfg, err := a.config(ctx, repo, m.Config.Digest); err == nil {
			info.Config = cfg
			info.Created = cfg.Created
			info.Platforms = append(info.Platforms, PlatformImage{
				Platform:  Platform{Architecture: cfg.Architecture, OS: cfg.OS, Variant: cfg.Variant},
				Digest:    digest,
				MediaType: m.MediaType,
				Size:      info.Size,
				Created:   cfg.Created,
			})
		} else {
			log.Printf("config %s@%s: %v", repo, m.Config.Digest, err)
		}
		writeJSON(w, http.StatusOK, info)
		return
	}

	// Image index: resolve each platform image concurrently.
	var children []Descriptor
	for _, d := range m.Manifests {
		if !isAttestation(d) {
			children = append(children, d)
		}
	}
	platforms := make([]PlatformImage, len(children))
	sizes := make([]map[string]int64, len(children))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i, d := range children {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			p := PlatformImage{Digest: d.Digest, MediaType: d.MediaType}
			if d.Platform != nil {
				p.Platform = *d.Platform
			}
			blobs := map[string]int64{}
			if cm, _, err := a.reg.Manifest(ctx, repo, d.Digest); err == nil {
				p.Size = imageSize(cm)
				blobs[cm.Config.Digest] = cm.Config.Size
				for _, l := range cm.Layers {
					blobs[l.Digest] = l.Size
				}
				if cfg, err := a.config(ctx, repo, cm.Config.Digest); err == nil {
					p.Created = cfg.Created
				}
			}
			platforms[i], sizes[i] = p, blobs
		}()
	}
	wg.Wait()

	// Total size = unique blobs across platforms (what is actually stored).
	unique := map[string]int64{}
	for _, s := range sizes {
		for k, v := range s {
			unique[k] = v
		}
	}
	for _, v := range unique {
		info.Size += v
	}
	for _, p := range platforms {
		if p.Created > info.Created {
			info.Created = p.Created
		}
	}
	info.Platforms = platforms
	writeJSON(w, http.StatusOK, info)
}

func (a *API) deleteManifest(w http.ResponseWriter, r *http.Request) {
	if a.cfg.ReadOnly {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "the UI is in read-only mode", "code": "READ_ONLY"})
		return
	}
	repo, ref, ok := a.params(w, r, true)
	if !ok {
		return
	}
	ctx := r.Context()
	digest, err := a.reg.ResolveDigest(ctx, repo, ref)
	if err != nil {
		writeError(w, err)
		return
	}
	if err := a.reg.DeleteManifest(ctx, repo, digest); err != nil {
		var re *RegistryError
		if errors.As(err, &re) && re.Status == http.StatusMethodNotAllowed {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "deletion is disabled on the registry: set REGISTRY_STORAGE_DELETE_ENABLED=true",
				"code":  "DELETE_DISABLED",
			})
			return
		}
		writeError(w, err)
		return
	}
	log.Printf("deleted %s@%s (requested as %q)", repo, digest, ref)
	writeJSON(w, http.StatusOK, map[string]string{"deleted": digest})
}
