// Package assets embeds the Gaze web UI files into the binary using Go's
// embed directive. This means the CLI ships as a single self-contained binary.
package assets

import (
	"crypto/sha256"
	_ "embed"
	"fmt"
	"net/http"
	"strings"
)

//go:embed web/index.html
var indexHTML string

//go:embed web/docs.html
var docsHTML string

//go:embed web/cli.html
var cliHTML string

//go:embed web/about.html
var aboutHTML string

//go:embed web/404.html
var notFoundHTML string

//go:embed web/style.css
var styleCSS string

//go:embed web/app.js
var appJS string

//go:embed web/about.css
var aboutCSS string

//go:embed web/about.js
var aboutJS string

//go:embed web/geist.woff2
var geistFont []byte

//go:embed web/geist-mono.woff2
var geistMonoFont []byte

//go:embed web/sw.js
var swJS string

//go:embed web/pako.min.js
var pakoJS string

var (
	styleETag = fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(styleCSS)))
	appETag   = fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(appJS)))
	pakoETag  = fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(pakoJS)))

	aboutCSSETag  = fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(aboutCSS)))
	aboutJSETag   = fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(aboutJS)))
	geistETag     = fmt.Sprintf(`"%x"`, sha256.Sum256(geistFont))
	geistMonoETag = fmt.Sprintf(`"%x"`, sha256.Sum256(geistMonoFont))
)

// IndexHTML returns the full content of the receiver web page.
func IndexHTML() string {
	return indexHTML
}

// DocsHTML returns the documentation page content.
func DocsHTML() string {
	return docsHTML
}

// CliHTML returns the CLI guide page content.
func CliHTML() string {
	return cliHTML
}

// AboutHTML returns the product page content.
func AboutHTML() string {
	return aboutHTML
}

// NotFoundHTML returns the 404 page content.
func NotFoundHTML() string {
	return notFoundHTML
}

// ServiceWorkerJS returns the content of the service worker file.
func ServiceWorkerJS() string {
	return swJS
}

// StaticHandler returns an http.Handler that serves the embedded CSS, JS and fonts.
func StaticHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/")
		var contentType string
		var etag string
		var content []byte

		switch path {
		case "style.css":
			contentType = "text/css; charset=utf-8"
			etag = styleETag
			content = []byte(styleCSS)
		case "app.js":
			contentType = "application/javascript; charset=utf-8"
			etag = appETag
			content = []byte(appJS)
		case "pako.min.js":
			contentType = "application/javascript; charset=utf-8"
			etag = pakoETag
			content = []byte(pakoJS)
		case "about.css":
			contentType = "text/css; charset=utf-8"
			etag = aboutCSSETag
			content = []byte(aboutCSS)
		case "about.js":
			contentType = "application/javascript; charset=utf-8"
			etag = aboutJSETag
			content = []byte(aboutJS)
		case "geist.woff2":
			contentType = "font/woff2"
			etag = geistETag
			content = geistFont
		case "geist-mono.woff2":
			contentType = "font/woff2"
			etag = geistMonoETag
			content = geistMonoFont
		default:
			http.NotFound(w, r)
			return
		}

		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Cache-Control", "public, max-age=86400, must-revalidate")
		w.Header().Set("ETag", etag)

		if match := r.Header.Get("If-None-Match"); match != "" && (match == etag || match == "*") {
			w.WriteHeader(http.StatusNotModified)
			return
		}

		w.Write(content)
	})
}

// RobotsTxtHandler serves a dynamic robots.txt file.
func RobotsTxtHandler(w http.ResponseWriter, r *http.Request) {
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	host := r.Header.Get("X-Forwarded-Host")
	if host == "" {
		host = r.Host
	}
	if host == "" {
		host = "localhost"
	}

	content := "User-agent: *\n" +
		"Allow: /\n" +
		"Sitemap: " + scheme + "://" + host + "/sitemap.xml\n"

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Write([]byte(content))
}

// SitemapXMLHandler serves a dynamic sitemap.xml file.
func SitemapXMLHandler(w http.ResponseWriter, r *http.Request) {
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	host := r.Header.Get("X-Forwarded-Host")
	if host == "" {
		host = r.Host
	}
	if host == "" {
		host = "localhost"
	}

	content := `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>` + scheme + `://` + host + `/</loc>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>` + scheme + `://` + host + `/about</loc>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>` + scheme + `://` + host + `/docs</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>` + scheme + `://` + host + `/cli</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
</urlset>`

	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Write([]byte(content))
}
