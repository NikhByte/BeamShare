// Package bundle joins several photos into one byte stream, so every
// transport (LAN HTTP, WebRTC, the relay), resume and encryption carry them
// exactly like a single file. The stream is a small header followed by the
// photos one after another:
//
//	"BEAMPHOTOS" 0x00 0x01   12-byte magic and format version
//	uint32 big-endian        length of the manifest
//	manifest                 JSON: {"version":1,"photos":[{"name","size","mime"}]}
//	photo 1 bytes, photo 2 bytes, ...
//
// The manifest travels inside the stream, so over the relay the photo names
// are end-to-end encrypted with the rest of the data.
package bundle

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Magic starts every bundle stream.
const Magic = "BEAMPHOTOS\x00\x01"

// Kind is the value of the "kind" metadata field for a bundle.
const Kind = "photos"

// MIME is the media type a bundle stream is served with.
const MIME = "application/x-beam-photos"

// Limits for one bundle.
const (
	MaxPhotos     = 200
	MaxPhotoBytes = 50 << 20
	MaxTotalBytes = 2 << 30
	maxManifest   = 1 << 20
)

// ErrNotAllPhotos is returned when a file in a multi-file send is not a photo.
var ErrNotAllPhotos = errors.New("beam sends several files only when they are all photos (jpg, jpeg, png, heic, heif, webp, gif)")

// Photo is one entry of the manifest.
type Photo struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	MIME string `json:"mime"`

	path string
}

// Manifest lists the photos in stream order.
type Manifest struct {
	Version int     `json:"version"`
	Photos  []Photo `json:"photos"`
}

// Bundle is a set of photos on disk, ready to be read as one stream.
type Bundle struct {
	Manifest Manifest
	header   []byte
	size     int64
}

var photoExt = map[string]string{
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".png":  "image/png",
	".gif":  "image/gif",
	".webp": "image/webp",
	".heic": "image/heic",
	".heif": "image/heif",
}

// IsPhotoName reports whether name has one of the accepted photo extensions.
func IsPhotoName(name string) bool {
	_, ok := photoExt[strings.ToLower(filepath.Ext(name))]
	return ok
}

// SniffPhoto reports whether the first bytes of a file look like one of the
// accepted image formats, so a renamed non-photo is refused.
func SniffPhoto(head []byte) bool {
	switch {
	case bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF}):
		return true // JPEG
	case bytes.HasPrefix(head, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}):
		return true
	case bytes.HasPrefix(head, []byte("GIF87a")), bytes.HasPrefix(head, []byte("GIF89a")):
		return true
	case len(head) >= 12 && string(head[0:4]) == "RIFF" && string(head[8:12]) == "WEBP":
		return true
	case len(head) >= 12 && string(head[4:8]) == "ftyp":
		switch string(head[8:12]) {
		case "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "avif":
			return true
		}
	}
	return false
}

// ExpandPaths turns the command-line paths into a list of files. A folder
// contributes the files directly inside it (not subfolders), skipping hidden
// files, in name order.
func ExpandPaths(paths []string) ([]string, error) {
	var files []string
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, fmt.Errorf("file not found: %s", p)
			}
			return nil, err
		}
		if !info.IsDir() {
			files = append(files, p)
			continue
		}
		entries, err := os.ReadDir(p)
		if err != nil {
			return nil, err
		}
		var inDir []string
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".") || e.IsDir() {
				continue
			}
			inDir = append(inDir, filepath.Join(p, e.Name()))
		}
		sort.Strings(inDir)
		if len(inDir) == 0 {
			return nil, fmt.Errorf("'%s' has no files to send", p)
		}
		files = append(files, inDir...)
	}
	return files, nil
}

// New checks that every path is a photo within the limits and builds the
// bundle. Names that repeat get " (2)", " (3)" ... so nothing is overwritten
// on the receiving side.
func New(paths []string) (*Bundle, error) {
	if len(paths) == 0 {
		return nil, errors.New("no photos to send")
	}
	if len(paths) > MaxPhotos {
		return nil, fmt.Errorf("%d photos is more than the %d one send can carry", len(paths), MaxPhotos)
	}
	var total int64
	used := map[string]int{}
	photos := make([]Photo, 0, len(paths))
	for _, p := range paths {
		abs, err := filepath.Abs(p)
		if err != nil {
			return nil, err
		}
		info, err := os.Stat(abs)
		if err != nil {
			return nil, fmt.Errorf("cannot access '%s': %v", p, err)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("'%s' is not a regular file", p)
		}
		name := filepath.Base(abs)
		mime, ok := photoExt[strings.ToLower(filepath.Ext(name))]
		if !ok {
			return nil, fmt.Errorf("'%s' is not a photo: %w", name, ErrNotAllPhotos)
		}
		head, err := readHead(abs, 16)
		if err != nil {
			return nil, fmt.Errorf("cannot read '%s': %v", p, err)
		}
		if !SniffPhoto(head) {
			return nil, fmt.Errorf("'%s' does not look like a photo inside: %w", name, ErrNotAllPhotos)
		}
		if info.Size() > MaxPhotoBytes {
			return nil, fmt.Errorf("'%s' is %d MB; one photo can be at most %d MB", name, info.Size()>>20, MaxPhotoBytes>>20)
		}
		total += info.Size()
		if total > MaxTotalBytes {
			return nil, fmt.Errorf("the photos add up to more than %d GB, the most one send can carry", MaxTotalBytes>>30)
		}
		photos = append(photos, Photo{Name: uniqueName(name, used), Size: info.Size(), MIME: mime, path: abs})
	}
	return fromPhotos(photos)
}

func fromPhotos(photos []Photo) (*Bundle, error) {
	m := Manifest{Version: 1, Photos: photos}
	js, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	header := make([]byte, 0, len(Magic)+4+len(js))
	header = append(header, Magic...)
	header = binary.BigEndian.AppendUint32(header, uint32(len(js)))
	header = append(header, js...)
	size := int64(len(header))
	for _, p := range photos {
		size += p.Size
	}
	return &Bundle{Manifest: m, header: header, size: size}, nil
}

func uniqueName(name string, used map[string]int) string {
	key := strings.ToLower(name)
	used[key]++
	if used[key] == 1 {
		return name
	}
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for n := used[key]; ; n++ {
		candidate := fmt.Sprintf("%s (%d)%s", base, n, ext)
		if used[strings.ToLower(candidate)] == 0 {
			used[strings.ToLower(candidate)] = 1
			return candidate
		}
	}
}

func readHead(path string, n int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, n)
	got, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return nil, err
	}
	return buf[:got], nil
}

// Size is the length of the whole stream, header included.
func (b *Bundle) Size() int64 { return b.size }

// Count is the number of photos.
func (b *Bundle) Count() int { return len(b.Manifest.Photos) }

// DisplayName is a name for the whole bundle that does not reveal any photo
// name (the relay sees it).
func (b *Bundle) DisplayName() string {
	if b.Count() == 1 {
		return "1 photo"
	}
	return fmt.Sprintf("%d photos", b.Count())
}

// Open returns a reader over the whole stream. It opens one photo at a time.
func (b *Bundle) Open() (*Reader, error) {
	return &Reader{b: b}, nil
}

// Reader reads and seeks a bundle stream as if it were one file.
type Reader struct {
	b    *Bundle
	pos  int64
	cur  *os.File
	curI int // index of the open photo, valid while cur != nil
}

// Read implements io.Reader.
func (r *Reader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.pos >= r.b.size {
		return 0, io.EOF
	}
	hdr := int64(len(r.b.header))
	if r.pos < hdr {
		n := copy(p, r.b.header[r.pos:])
		r.pos += int64(n)
		return n, nil
	}
	i, within := r.locate(r.pos)
	photo := r.b.Manifest.Photos[i]
	if r.cur == nil || r.curI != i {
		if r.cur != nil {
			r.cur.Close()
			r.cur = nil
		}
		f, err := os.Open(photo.path)
		if err != nil {
			return 0, err
		}
		r.cur, r.curI = f, i
	}
	left := photo.Size - within
	if int64(len(p)) > left {
		p = p[:left]
	}
	n, err := r.cur.ReadAt(p, within)
	r.pos += int64(n)
	if err == io.EOF {
		if int64(n) < left {
			return n, fmt.Errorf("'%s' got shorter while it was being sent", photo.Name)
		}
		err = nil
	}
	return n, err
}

// locate returns the photo index and the offset inside it for a stream
// position past the header.
func (r *Reader) locate(pos int64) (int, int64) {
	off := pos - int64(len(r.b.header))
	for i, p := range r.b.Manifest.Photos {
		if off < p.Size {
			return i, off
		}
		off -= p.Size
	}
	last := len(r.b.Manifest.Photos) - 1
	return last, r.b.Manifest.Photos[last].Size
}

// Seek implements io.Seeker.
func (r *Reader) Seek(offset int64, whence int) (int64, error) {
	var abs int64
	switch whence {
	case io.SeekStart:
		abs = offset
	case io.SeekCurrent:
		abs = r.pos + offset
	case io.SeekEnd:
		abs = r.b.size + offset
	default:
		return 0, errors.New("bundle: invalid whence")
	}
	if abs < 0 {
		return 0, errors.New("bundle: negative position")
	}
	r.pos = abs
	return abs, nil
}

// Close implements io.Closer.
func (r *Reader) Close() error {
	if r.cur != nil {
		err := r.cur.Close()
		r.cur = nil
		return err
	}
	return nil
}

// ParseHeader reads the header of a bundle stream and returns the manifest
// and the header length (where the first photo starts).
func ParseHeader(r io.Reader) (Manifest, int64, error) {
	var m Manifest
	head := make([]byte, len(Magic)+4)
	if _, err := io.ReadFull(r, head); err != nil {
		return m, 0, fmt.Errorf("photo bundle header: %w", err)
	}
	if string(head[:len(Magic)]) != Magic {
		return m, 0, errors.New("not a photo bundle")
	}
	n := binary.BigEndian.Uint32(head[len(Magic):])
	if n == 0 || n > maxManifest {
		return m, 0, fmt.Errorf("photo bundle manifest of %d bytes", n)
	}
	js := make([]byte, n)
	if _, err := io.ReadFull(r, js); err != nil {
		return m, 0, fmt.Errorf("photo bundle manifest: %w", err)
	}
	if err := json.Unmarshal(js, &m); err != nil {
		return m, 0, fmt.Errorf("photo bundle manifest: %w", err)
	}
	if m.Version != 1 || len(m.Photos) == 0 || len(m.Photos) > MaxPhotos {
		return m, 0, errors.New("photo bundle manifest is not valid")
	}
	for _, p := range m.Photos {
		if p.Size < 0 || p.Size > MaxPhotoBytes {
			return m, 0, errors.New("photo bundle manifest has an invalid size")
		}
	}
	return m, int64(len(head)) + int64(n), nil
}
