package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/service"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/store/filestore"
)

const fileTestUUID = "aaaaaaaaaaaaaaaaaaaaa"

func lockedFileChannel(context.Context, string) (service.PublicStatusOutput, error) {
	return service.PublicStatusOutput{OK: true, State: "locked", ExpiresAt: time.Now().Add(time.Hour)}, nil
}

func legacyInitiateRequest(count int, total int64) filestore.FileUploadInitiateRequest {
	return filestore.FileUploadInitiateRequest{ChannelUUID: fileTestUUID, ChunkCount: count, TotalCiphertextBytes: total}
}

func testPresignedURL(path string, ttl time.Duration) string {
	return path + "?X-Amz-Date=" + time.Now().UTC().Format("20060102T150405Z") + "&X-Amz-Expires=" + strconv.Itoa(int(ttl/time.Second))
}

func fileRequest(t *testing.T, router http.Handler, method, path string, body any, status int) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	switch v := body.(type) {
	case nil:
	case io.Reader:
		reader = v
	case string:
		reader = strings.NewReader(v)
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		reader = strings.NewReader(string(raw))
	}
	res := httptest.NewRecorder()
	router.ServeHTTP(res, httptest.NewRequest(method, "/api/"+path, reader))
	if res.Code != status {
		t.Fatalf("%s %s status = %d, want %d: %s", method, path, res.Code, status, res.Body.String())
	}
	return res
}

func pq1FileRequest(uploadID string) filestore.FileUploadCompleteRequest {
	encode := func(size int) string { return base64.RawURLEncoding.EncodeToString(make([]byte, size)) }
	return filestore.FileUploadCompleteRequest{
		ChannelUUID: fileTestUUID, CryptoSuite: filestore.CryptoSuitePQ1, UploadID: uploadID,
		ChunkSizeBytes: 4 * 1024 * 1024, ChunkCount: 1, TotalCiphertextBytes: 32, TotalPlaintextBytes: 16,
		BaseIV: encode(12), KEMCiphertext: encode(1120), KDFSalt: encode(32),
		Chunks: []filestore.FileUploadCompleteChunk{{Index: 0, ETag: "etag-stub", CiphertextBytes: 32, CiphertextHash: strings.Repeat("a", 64)}},
	}
}

func pq1ProxyRef() filestore.MultipartFileRef {
	ref := newProxyFileRef()
	req := pq1FileRequest("")
	ref.CryptoSuite, ref.BaseIV, ref.EncContentKey = req.CryptoSuite, req.BaseIV, ""
	ref.KEMCiphertext, ref.KDFSalt, ref.ChunkSizeBytes = req.KEMCiphertext, req.KDFSalt, req.ChunkSizeBytes
	return ref
}

func TestPQ1FileProxySession(t *testing.T) {
	t.Parallel()
	const suite = filestore.CryptoSuitePQ1
	expiresAt := time.Now().Add(time.Minute).Truncate(time.Millisecond)
	ref := pq1ProxyRef()
	completeCalls, putCalls := 0, 0
	router := newProxyTestRouter(stubFileStore{
		usePresignedURLs: func() bool { return false },
		putChunk: func(context.Context, string, int, io.Reader, int64) (string, error) {
			putCalls++
			return "etag-stub", nil
		},
		completeUpload: func(_ context.Context, input filestore.FileUploadCompleteRequest) (filestore.MultipartFileRef, error) {
			completeCalls++
			if input.CryptoSuite != suite || input.ChannelUUID != fileTestUUID || input.ChunkCount != 1 {
				t.Fatal("wrong upload binding")
			}
			return ref, nil
		},
		getChunk: func(context.Context, string) (io.ReadCloser, error) {
			return io.NopCloser(strings.NewReader(strings.Repeat("x", 32))), nil
		},
	}, stubProtocol{
		publicStatus: func(_ context.Context, uuid string) (service.PublicStatusOutput, error) {
			if uuid != fileTestUUID {
				t.Fatal("unexpected channel lookup")
			}
			return service.PublicStatusOutput{OK: true, State: "locked", CryptoSuite: suite, ExpiresAt: expiresAt}, nil
		},
		decryptFetch: func(context.Context, string) (service.DecryptFetchOutput, error) {
			return service.DecryptFetchOutput{OK: true, FileRef: &ref, CryptoSuite: suite, ExpiresAt: expiresAt, CipherVersion: 1}, nil
		},
	})
	init := legacyInitiateRequest(1, 32)
	init.CryptoSuite = "unknown"
	fileRequest(t, router, "POST", "file/initiate", init, 400)
	init.CryptoSuite = ""
	fileRequest(t, router, "POST", "file/initiate", init, 409)
	init.CryptoSuite = suite
	res := fileRequest(t, router, "POST", "file/initiate", init, 200)
	var upload filestore.FileUploadInitiateResponse
	if err := json.Unmarshal(res.Body.Bytes(), &upload); err != nil || upload.CryptoSuite != suite || len(upload.Chunks) != 1 {
		t.Fatal("invalid initiate response")
	}
	a := newProxyTargetAuthorizer(testUploadTokenSecret)
	session, ok := a.UploadSession(upload.UploadID)
	if !ok || session.cryptoSuite != suite || !session.expiresAt.Equal(expiresAt) || session.chunkCount != 1 || session.totalCiphertextBytes != 32 {
		t.Fatal("upload session missing signed claims")
	}
	target, ok := a.UploadTarget(strings.TrimPrefix(upload.Chunks[0].UploadURL, "file/chunk/"))
	if !ok || !target.expiresAt.Equal(expiresAt) || target.uploadID != upload.UploadID {
		t.Fatal("invalid upload grant")
	}
	fileRequest(t, router, "PUT", upload.Chunks[0].UploadURL, "short", 400)
	res = fileRequest(t, router, "PUT", upload.Chunks[0].UploadURL, strings.Repeat("x", 32), 200)
	if putCalls != 1 || res.Header().Get("ETag") != "etag-stub" || !strings.Contains(res.Body.String(), suite) {
		t.Fatal("bad upload receipt")
	}

	req := pq1FileRequest(upload.UploadID)
	wrong := req
	wrong.ChannelUUID = strings.Repeat("b", 21)
	fileRequest(t, router, "POST", "file/complete", wrong, 400)
	wrong = req
	wrong.ChunkCount = 0
	fileRequest(t, router, "POST", "file/complete", wrong, 400)
	wrong = req
	wrong.TotalPlaintextBytes++
	wrong.TotalCiphertextBytes++
	wrong.Chunks = append([]filestore.FileUploadCompleteChunk{}, req.Chunks...)
	wrong.Chunks[0].CiphertextBytes++
	fileRequest(t, router, "POST", "file/complete", wrong, 400)
	wrong = req
	wrong.CryptoSuite, wrong.ChannelUUID, wrong.ChunkCount = "", "", 0
	wrong.KEMCiphertext, wrong.KDFSalt, wrong.EncContentKey = "", "", "ZW5jLWtleQ"
	fileRequest(t, router, "POST", "file/complete", wrong, 409)
	wrong = req
	wrong.EncContentKey = "ZW5jLWtleQ"
	fileRequest(t, router, "POST", "file/complete", wrong, 400)

	res = fileRequest(t, router, "POST", "file/complete", req, 200)
	var complete filestore.FileUploadCompleteResponse
	if err := json.Unmarshal(res.Body.Bytes(), &complete); err != nil || completeCalls != 1 || complete.CryptoSuite != suite || complete.FileRef.CryptoSuite != suite {
		t.Fatal("invalid complete response")
	}
	fileRequest(t, router, "PUT", upload.Chunks[0].UploadURL, strings.Repeat("x", 32), 404)
	res = fileRequest(t, router, "GET", "file/fetch/"+fileTestUUID, nil, 200)
	var fetch filestore.FileFetchResponse
	if err := json.Unmarshal(res.Body.Bytes(), &fetch); err != nil || fetch.CryptoSuite != suite || len(fetch.Chunks) != 1 {
		t.Fatal("invalid fetch response")
	}
	downloadURL := fetch.Chunks[0].DownloadURL
	download, ok := a.DownloadTarget(strings.TrimPrefix(downloadURL, "file/download/"))
	if !ok || !download.expiresAt.Equal(expiresAt) || download.cryptoSuite != suite {
		t.Fatal("invalid download grant")
	}
	fileRequest(t, router, "GET", downloadURL, nil, 200)
	expiresAt = time.Now()
	fileRequest(t, router, "GET", downloadURL, nil, 404)
	fileRequest(t, router, "GET", "file/fetch/"+fileTestUUID, nil, 404)
	fileRequest(t, router, "POST", "file/complete", req, 404)
	fileRequest(t, router, "POST", "file/initiate", legacyInitiateRequest(1, 32), 404)
}

func TestFilePresignedDeadlines(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		delta time.Duration
		want  int
	}{
		{"bounded", 0, 200}, {"excess", time.Minute, 400}, {"too short", 0, 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			remaining := 30 * time.Second
			if tc.name == "too short" {
				remaining = 900 * time.Millisecond
			}
			deadline := time.Now().Add(remaining)
			sign := func(ttl time.Duration) (string, error) {
				if ttl < time.Second || ttl > remaining || ttl%time.Second != 0 {
					t.Fatalf("unexpected presigned TTL %s", ttl)
				}
				return testPresignedURL("https://s3.example/object", ttl+tc.delta), nil
			}
			router := newProxyTestRouter(stubFileStore{
				presignedUpload: func(_ context.Context, _ string, _ int, _ int64, ttl time.Duration) (string, error) { return sign(ttl) },
				presignedDownload: func(_ context.Context, _ filestore.MultipartFileRef, _ int, ttl time.Duration) (string, error) {
					return sign(ttl)
				},
			}, stubProtocol{
				publicStatus: func(context.Context, string) (service.PublicStatusOutput, error) {
					return service.PublicStatusOutput{OK: true, State: "delivered", ExpiresAt: deadline}, nil
				},
				decryptFetch: func(context.Context, string) (service.DecryptFetchOutput, error) {
					ref := newProxyFileRef()
					return service.DecryptFetchOutput{OK: true, FileRef: &ref, ExpiresAt: deadline}, nil
				},
			})
			fileRequest(t, router, "POST", "file/initiate", legacyInitiateRequest(1, 32), tc.want)
			fileRequest(t, router, "GET", "file/fetch/"+fileTestUUID, nil, tc.want)
		})
	}
	now := time.Unix(1730000000, 0).UTC()
	path := "https://s3.example/object?X-Amz-Date=" + now.Format("20060102T150405Z") + "&X-Amz-Expires=60"
	if !validPresignedDeadline(path, now, now.Add(time.Minute)) {
		t.Fatal("exact cutoff must be accepted")
	}
	for _, u := range []string{"https://s3.example/object", path + "&X-Amz-Date=ignored", path + "&X-Amz-Expires=1", path + "0", path + "x"} {
		if validPresignedDeadline(u, now, now.Add(time.Minute)) {
			t.Fatal("invalid presign accepted")
		}
	}
}

func TestLegacyFileGrantRechecksDuringStorage(t *testing.T) {
	t.Parallel()
	a := newProxyTargetAuthorizer(testUploadTokenSecret)
	deadline := time.Now().Add(time.Minute)
	id, err := a.IssueUploadSession(legacyInitiateRequest(1, 32), deadline)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(id)
	if err != nil || strings.Contains(string(raw), "cryptoSuite") {
		t.Fatal("RSA token format changed")
	}
	upload, err := a.IssueUploadTarget(id, 0, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.IssueUploadTarget(id, 0, 0); err == nil {
		t.Fatal("zero TTL renewed an upload grant")
	}
	ref := newProxyFileRef()
	download, err := a.IssueDownloadTarget(proxyDownloadTarget{channelUUID: fileTestUUID, storageKey: ref.Chunks[0].StorageKey, ciphertextHash: ref.Chunks[0].CiphertextHash, expiresAt: deadline})
	if err != nil {
		t.Fatal(err)
	}
	channelExpiry := deadline
	shorten := func() { channelExpiry = time.Now() }
	router := newProxyTestRouter(stubFileStore{
		putChunk: func(context.Context, string, int, io.Reader, int64) (string, error) { shorten(); return "etag", nil },
		getChunk: func(context.Context, string) (io.ReadCloser, error) {
			shorten()
			return io.NopCloser(strings.NewReader("private")), nil
		},
		completeUpload: func(context.Context, filestore.FileUploadCompleteRequest) (filestore.MultipartFileRef, error) {
			shorten()
			return ref, nil
		},
		presignedUpload: func(_ context.Context, _ string, _ int, _ int64, ttl time.Duration) (string, error) {
			shorten()
			return testPresignedURL("https://s3.example/upload", ttl), nil
		},
		presignedDownload: func(_ context.Context, _ filestore.MultipartFileRef, _ int, ttl time.Duration) (string, error) {
			shorten()
			return testPresignedURL("https://s3.example/download", ttl), nil
		},
	}, stubProtocol{
		publicStatus: func(context.Context, string) (service.PublicStatusOutput, error) {
			return service.PublicStatusOutput{OK: true, State: "locked", ExpiresAt: channelExpiry}, nil
		},
		decryptFetch: func(context.Context, string) (service.DecryptFetchOutput, error) {
			return service.DecryptFetchOutput{OK: true, FileRef: &ref, ExpiresAt: channelExpiry}, nil
		},
	})
	fileRequest(t, router, "PUT", buildProxyUploadURL(upload), "chunk", 404)
	channelExpiry = deadline
	res := fileRequest(t, router, "GET", buildProxyDownloadURL(download), nil, 404)
	if strings.Contains(res.Body.String(), "private") {
		t.Fatal("expired bytes escaped")
	}
	channelExpiry = deadline
	req := pq1FileRequest(id)
	req.CryptoSuite, req.ChannelUUID, req.ChunkCount = "", "", 0
	req.KEMCiphertext, req.KDFSalt, req.EncContentKey = "", "", "ZW5jLWtleQ"
	fileRequest(t, router, "POST", "file/complete", req, 404)
	channelExpiry = deadline
	fileRequest(t, router, "POST", "file/initiate", legacyInitiateRequest(1, 32), 404)
	channelExpiry = deadline
	fileRequest(t, router, "GET", "file/fetch/"+fileTestUUID, nil, 404)
}

func TestFileGrantExpiryDuringIssuance(t *testing.T) {
	t.Parallel()
	for _, stage := range []string{"session", "storage failure", "upload target", "download target"} {
		t.Run(stage, func(t *testing.T) {
			now := time.Now().UTC().Truncate(time.Millisecond)
			expiry := now.Add(time.Minute)
			if stage == "session" {
				// A positive sub-millisecond remainder cannot be signed in Unix milliseconds.
				expiry = now.Add(time.Microsecond)
			}
			targets := newProxyTargetAuthorizer(testUploadTokenSecret)
			targets.now = func() time.Time { return now }
			protocol := stubProtocol{
				publicStatus: func(context.Context, string) (service.PublicStatusOutput, error) {
					return service.PublicStatusOutput{OK: true, State: "locked", ExpiresAt: expiry}, nil
				},
				decryptFetch: func(context.Context, string) (service.DecryptFetchOutput, error) {
					ref := newProxyFileRef()
					return service.DecryptFetchOutput{OK: true, FileRef: &ref, ExpiresAt: expiry}, nil
				},
			}
			storage := stubFileStore{
				initiate: func(context.Context, string, int) error {
					if stage == "storage failure" {
						now = expiry
						return context.DeadlineExceeded
					}
					return nil
				},
				usePresignedURLs: func() bool {
					now = expiry
					return false
				},
			}
			policy := FilePolicy{MaxFileBytes: 64, ChunkSizeBytes: 16, MaxChunks: 4, MultipartSupported: true}
			var res *httptest.ResponseRecorder
			if stage == "download target" {
				handler := fileFetchHandler(protocol, storage, targets, slog.Default())
				res = fileRequest(t, handler, "GET", "file/fetch/"+fileTestUUID, nil, 404)
			} else {
				handler := fileInitiateHandler(protocol, storage, policy, targets, nil, nil, slog.Default(), defaultMaxProtocolBodyBytes)
				res = fileRequest(t, handler, "POST", "file/initiate", legacyInitiateRequest(1, 32), 404)
			}
			if !strings.Contains(res.Body.String(), "NOT_FOUND") {
				t.Fatal("terminal error must take precedence")
			}
		})
	}
}
