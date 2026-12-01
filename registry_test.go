package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestParseChallenge(t *testing.T) {
	got := parseChallenge(`realm="https://auth.example.com/token",service="registry",scope="repository:a/b:pull,push"`)
	want := map[string]string{"realm": "https://auth.example.com/token", "service": "registry", "scope": "repository:a/b:pull,push"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}

func TestScopeFor(t *testing.T) {
	cases := map[string]string{
		"GET /v2/_catalog":                  "registry:catalog:*",
		"GET /v2/a/b/tags/list":             "repository:a/b:pull",
		"DELETE /v2/a/manifests/sha256:abc": "repository:a:delete",
		"GET /v2/x/blobs/sha256:abc":        "repository:x:pull",
		"GET /v2/":                          "",
	}
	for in, want := range cases {
		m, p, _ := strings.Cut(in, " ")
		if got := scopeFor(m, p); got != want {
			t.Errorf("scopeFor(%q) = %q, want %q", in, got, want)
		}
	}
}

// Fake registry protected by the bearer token flow, with a paginated catalog.
func TestBearerAuthAndPagination(t *testing.T) {
	var tokenCalls int
	mux := http.NewServeMux()
	var srv *httptest.Server
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != "admin" || p != "secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		tokenCalls++
		_ = json.NewEncoder(w).Encode(map[string]string{"token": "tok-" + r.URL.Query().Get("scope")})
	})
	mux.HandleFunc("/v2/_catalog", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok-registry:catalog:*" {
			w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer realm="%s/token",service="test",scope="registry:catalog:*"`, srv.URL))
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Query().Get("last") == "" {
			w.Header().Set("Link", `</v2/_catalog?last=b&n=2>; rel="next"`)
			_, _ = w.Write([]byte(`{"repositories":["a","b"]}`))
			return
		}
		_, _ = w.Write([]byte(`{"repositories":["c"]}`))
	})
	srv = httptest.NewServer(mux)
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	c := NewClient(u, "admin", "secret", false)
	repos, err := c.Catalog(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(repos, ",") != "a,b,c" {
		t.Fatalf("repos = %v", repos)
	}
	if tokenCalls != 1 {
		t.Fatalf("token fetched %d times, want 1 (should be cached)", tokenCalls)
	}
}

func TestDeleteDisabled(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("HEAD /v2/app/manifests/v1", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Docker-Content-Digest", "sha256:abc")
	})
	mux.HandleFunc("DELETE /v2/app/manifests/sha256:abc", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusMethodNotAllowed)
		_, _ = w.Write([]byte(`{"errors":[{"code":"UNSUPPORTED","message":"The operation is unsupported."}]}`))
	})
	reg := httptest.NewServer(mux)
	defer reg.Close()
	u, _ := url.Parse(reg.URL)

	api := http.NewServeMux()
	NewAPI(NewClient(u, "", "", false), Config{}).Routes(api)
	rec := httptest.NewRecorder()
	api.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/manifest?repo=app&ref=v1", nil))
	if rec.Code != http.StatusMethodNotAllowed || !strings.Contains(rec.Body.String(), "DELETE_DISABLED") {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}

	ro := http.NewServeMux()
	NewAPI(NewClient(u, "", "", false), Config{ReadOnly: true}).Routes(ro)
	rec = httptest.NewRecorder()
	ro.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/manifest?repo=app&ref=v1", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("read-only: got %d", rec.Code)
	}
}

func TestInputValidation(t *testing.T) {
	api := http.NewServeMux()
	u, _ := url.Parse("http://127.0.0.1:1")
	NewAPI(NewClient(u, "", "", false), Config{}).Routes(api)
	for _, q := range []string{"repo=../x&ref=v1", "repo=a&ref=../../x", "repo=A&ref=v1", "repo=a/&ref=v1"} {
		rec := httptest.NewRecorder()
		api.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/manifest?"+q, nil))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", q, rec.Code)
		}
	}
}
