package main

import (
	"io/fs"
	"regexp"
	"strings"
	"testing"
)

// The UI is served with a strict CSP (default-src 'self', no inline style or
// script): anything below would be silently blocked by the browser.
var cspViolations = []struct {
	ext  string // "" = every file
	what string
	re   *regexp.Regexp
}{
	{"", "inline style attribute", regexp.MustCompile(`style\s*=\s*["']`)},
	{".html", "inline <script> without src", regexp.MustCompile(`<script(?:\s[^>]*)?>`)},
	{".html", "external src/href", regexp.MustCompile(`(?:src|href)\s*=\s*["']\s*(?:https?:)?//`)},
	{".css", "@import", regexp.MustCompile(`@import`)},
	{".css", "external url()", regexp.MustCompile(`url\(\s*["']?\s*(?:https?:)?//`)},
}

func TestWebAssetsCSPSafe(t *testing.T) {
	err := fs.WalkDir(webFS, "web", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := fs.ReadFile(webFS, path)
		if err != nil {
			return err
		}
		for _, v := range cspViolations {
			if v.ext != "" && !strings.HasSuffix(path, v.ext) {
				continue
			}
			for _, m := range v.re.FindAllString(string(b), -1) {
				if v.what == "inline <script> without src" && strings.Contains(m, "src=") {
					continue
				}
				t.Errorf("%s: %s: %q", path, v.what, m)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
