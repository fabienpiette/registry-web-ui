// Command registry-web-ui serves a web interface to browse and manage a
// self-hosted Docker Registry (distribution, image `registry:2`/`registry:3`).
package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

var version = "dev"

//go:embed web
var webFS embed.FS

type Config struct {
	Listen           string
	RegistryURL      *url.URL
	RegistryUser     string
	RegistryPassword string
	Insecure         bool
	PublicHost       string
	ReadOnly         bool
	UIUser           string
	UIPassword       string
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

// envSecret reads KEY, or the content of the file named by KEY_FILE (Docker secrets).
func envSecret(key string) string {
	if f := os.Getenv(key + "_FILE"); f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			log.Fatalf("%s_FILE: %v", key, err)
		}
		return strings.TrimRight(string(b), "\r\n")
	}
	return os.Getenv(key)
}

func envBool(key string) bool {
	switch strings.ToLower(os.Getenv(key)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func loadConfig() Config {
	raw := env("REGISTRY_URL", "http://registry:5000")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		log.Fatalf("invalid REGISTRY_URL %q", raw)
	}
	return Config{
		Listen:           env("LISTEN_ADDR", ":8080"),
		RegistryURL:      u,
		RegistryUser:     envSecret("REGISTRY_USERNAME"),
		RegistryPassword: envSecret("REGISTRY_PASSWORD"),
		Insecure:         envBool("REGISTRY_INSECURE"),
		PublicHost:       env("REGISTRY_PUBLIC_HOST", u.Host),
		ReadOnly:         envBool("READ_ONLY"),
		UIUser:           envSecret("UI_USERNAME"),
		UIPassword:       envSecret("UI_PASSWORD"),
	}
}

func basicAuth(user, pass string, next http.Handler) http.Handler {
	if user == "" && pass == "" {
		return next
	}
	hu, hp := sha256.Sum256([]byte(user)), sha256.Sum256([]byte(pass))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			next.ServeHTTP(w, r)
			return
		}
		u, p, ok := r.BasicAuth()
		gu, gp := sha256.Sum256([]byte(u)), sha256.Sum256([]byte(p))
		if !ok || subtle.ConstantTimeCompare(hu[:], gu[:])&subtle.ConstantTimeCompare(hp[:], gp[:]) != 1 {
			w.Header().Set("WWW-Authenticate", `Basic realm="Registry UI", charset="UTF-8"`)
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'")
		// Mutating requests must come from the UI itself (basic CSRF guard).
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Header.Get("X-Requested-With") != "registry-web-ui" {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		if strings.HasPrefix(r.URL.Path, "/api/") && (r.Method != http.MethodGet || rec.status >= 400) {
			log.Printf("%s %s %d %s", r.Method, r.URL.RequestURI(), rec.status, time.Since(start).Round(time.Millisecond))
		}
	})
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		// Used by the Docker HEALTHCHECK (the image has no shell nor curl).
		addr := env("LISTEN_ADDR", ":8080")
		if strings.HasPrefix(addr, ":") {
			addr = "127.0.0.1" + addr
		}
		resp, err := http.Get("http://" + addr + "/healthz")
		if err != nil || resp.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		os.Exit(0)
	}

	cfg := loadConfig()
	reg := NewClient(cfg.RegistryURL, cfg.RegistryUser, cfg.RegistryPassword, cfg.Insecure)

	mux := http.NewServeMux()
	NewAPI(reg, cfg).Routes(mux)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	static, _ := fs.Sub(webFS, "web")
	mux.Handle("GET /", http.FileServerFS(static))

	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           middleware(basicAuth(cfg.UIUser, cfg.UIPassword, mux)),
		ReadHeaderTimeout: 10 * time.Second,
	}

	log.Printf("registry-web-ui %s listening on %s, registry %s (read-only=%v, ui-auth=%v)",
		version, cfg.Listen, cfg.RegistryURL.Redacted(), cfg.ReadOnly, cfg.UIUser != "")
	if cfg.UIUser == "" {
		log.Printf("warning: UI_USERNAME/UI_PASSWORD not set, the UI is not protected by authentication")
	}

	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}
