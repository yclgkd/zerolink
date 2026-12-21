package filestore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"
)

func testPQ1Upload(t *testing.T) (FileUploadCompleteRequest, [][]byte) {
	t.Helper()
	const channel = "aaaaaaaaaaaaaaaaaaaaa"
	// The router verifies the trailing HMAC. The store reads the signed claims.
	payload := []byte(`{"v":"1","cryptoSuite":"MLKEM768-X25519","channelUuid":"aaaaaaaaaaaaaaaaaaaaa","chunkCount":2,"totalCiphertextBytes":45,"issuedAt":1,"expiresAt":2,"nonce":"AQ"}`)
	uploadID := base64.RawURLEncoding.EncodeToString(append(payload, make([]byte, 1+sha256.Size)...))
	req := FileUploadCompleteRequest{
		ChannelUUID: channel, CryptoSuite: CryptoSuitePQ1, UploadID: uploadID,
		ChunkSizeBytes: 8, ChunkCount: 2, TotalPlaintextBytes: 13, TotalCiphertextBytes: 45,
		BaseIV: strings.Repeat("A", 16), KEMCiphertext: strings.Repeat("A", 1494), KDFSalt: strings.Repeat("A", 43),
	}
	bodies := [][]byte{bytes.Repeat([]byte{1}, 24), bytes.Repeat([]byte{2}, 21)}
	for i, body := range bodies {
		req.Chunks = append(req.Chunks, FileUploadCompleteChunk{
			Index: i, CiphertextBytes: int64(len(body)), ETag: fmt.Sprintf("etag-%d", i),
			CiphertextHash: fmt.Sprintf("%x", sha256.Sum256(body)),
		})
	}
	return req, bodies
}

func seedPQ1Upload(t *testing.T, fake *fakeS3Server, req FileUploadCompleteRequest, bodies [][]byte) string {
	t.Helper()
	id := fmt.Sprintf("pq1.%x", sha256.Sum256([]byte(req.UploadID)))
	for i, body := range bodies {
		fake.objects[uploadObjectKey(id, i)] = fakeS3Object{etag: req.Chunks[i].ETag, size: int64(len(body)), body: body}
	}
	return id
}

func TestPQ1CompletedFileOwnership(t *testing.T) {
	ctx := context.Background()
	req, bodies := testPQ1Upload(t)
	fake := newFakeS3Server(t)
	id := seedPQ1Upload(t, fake, req, bodies)
	store, server := newTestS3Store(t, fake)
	defer server.Close()
	if err := store.Initiate(ctx, req.UploadID, req.ChunkCount); err != nil {
		t.Fatal(err)
	}
	if err := store.VerifyCompletedFile(ctx, req.ChannelUUID, req.fileRef(id)); err == nil {
		t.Fatal("accepted unfinished upload")
	}
	ref, err := store.CompleteUpload(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if ref.CryptoSuite != CryptoSuitePQ1 || ref.KDFSalt != req.KDFSalt || ref.KEMCiphertext != req.KEMCiphertext ||
		ref.EncContentKey != "" || ref.Chunks[0].StorageKey != "files/"+id+"/final/0000.bin" {
		t.Fatal("incorrect pq1 file reference")
	}
	req.Chunks[0].ETag = `"etag-0"`
	retry, err := store.CompleteUpload(ctx, req)
	if err != nil || !reflect.DeepEqual(retry, ref) || len(fake.copySourceIfMatches) != 2 {
		t.Fatalf("idempotent retry failed: %v", err)
	}
	if err := store.VerifyCompletedFile(ctx, req.ChannelUUID, ref); err != nil {
		t.Fatal(err)
	}
	if err := store.VerifyCompletedFile(ctx, "bbbbbbbbbbbbbbbbbbbbb", ref); err == nil {
		t.Fatal("accepted completed file for different channel")
	}
	for name, mutate := range map[string]func(*MultipartFileRef){
		"material": func(r *MultipartFileRef) { r.KDFSalt = strings.Repeat("B", 42) + "A" },
		"hash":     func(r *MultipartFileRef) { r.Chunks[0].CiphertextHash = strings.Repeat("a", 64) },
		"source":   func(r *MultipartFileRef) { r.Chunks[1].StorageKey = uploadObjectKey(id, 1) },
		"mixed upload": func(r *MultipartFileRef) {
			r.Chunks[1].StorageKey = finalUploadObjectKey("pq1."+strings.Repeat("b", 64), 1)
		},
		"duplicate": func(r *MultipartFileRef) { r.Chunks[1].StorageKey = r.Chunks[0].StorageKey },
		"backend":   func(r *MultipartFileRef) { r.StorageBackend = FileStorageBackendR2 },
	} {
		t.Run(name, func(t *testing.T) {
			changed := ref
			changed.Chunks = append([]MultipartFileRefChunk(nil), ref.Chunks...)
			mutate(&changed)
			if err := store.VerifyCompletedFile(ctx, req.ChannelUUID, changed); err == nil {
				t.Fatal("accepted modified file reference")
			}
		})
	}
	key := ref.Chunks[0].StorageKey
	fake.mu.Lock()
	object := fake.objects[key]
	object.etag = "replacement"
	fake.objects[key] = object
	fake.mu.Unlock()
	if err := store.VerifyCompletedFile(ctx, req.ChannelUUID, ref); err == nil {
		t.Fatal("accepted replaced object")
	}
	if _, err := store.CompleteUpload(ctx, req); err == nil {
		t.Fatal("accepted retry after object replacement")
	}
}

func TestPQ1RejectsMismatchedUpload(t *testing.T) {
	for name, mutate := range map[string]func(*FileUploadCompleteRequest){
		"unbound ID":    func(r *FileUploadCompleteRequest) { r.UploadID = "AQ" },
		"other channel": func(r *FileUploadCompleteRequest) { r.ChannelUUID = "bbbbbbbbbbbbbbbbbbbbb" },
		"wrong suite": func(r *FileUploadCompleteRequest) {
			id := r.UploadID
			*r = testCompleteUploadRequest()
			r.UploadID = id
		},
		"wrong total": func(r *FileUploadCompleteRequest) {
			r.Chunks[1].CiphertextBytes--
			r.TotalPlaintextBytes--
			r.TotalCiphertextBytes--
		},
		"etag": func(r *FileUploadCompleteRequest) { r.Chunks[0].ETag = "invalid" },
		"hash": func(r *FileUploadCompleteRequest) { r.Chunks[1].CiphertextHash = strings.Repeat("0", 64) },
	} {
		t.Run(name, func(t *testing.T) {
			req, bodies := testPQ1Upload(t)
			fake := newFakeS3Server(t)
			id := seedPQ1Upload(t, fake, req, bodies)
			store, server := newTestS3Store(t, fake)
			defer server.Close()
			mutate(&req)
			if _, err := store.CompleteUpload(context.Background(), req); err == nil {
				t.Fatal("accepted mismatched upload")
			}
			fake.mu.Lock()
			defer fake.mu.Unlock()
			for key, object := range fake.objects {
				if strings.Contains(key, req.UploadID) && len(req.UploadID) > 30 {
					t.Fatal("leaked upload token into object key")
				}
				if key == completionObjectKey(id) && object.metadata.Get("X-Amz-Meta-"+uploadCompletionStateMetadata) == string(uploadCompletionCompleted) {
					t.Fatal("unexpected completed marker")
				}
			}
		})
	}
}

func TestPQ1FileShapes(t *testing.T) {
	for name, mutate := range map[string]func(*FileUploadCompleteRequest){
		"unknown suite":   func(r *FileUploadCompleteRequest) { r.CryptoSuite = "unknown" },
		"missing suite":   func(r *FileUploadCompleteRequest) { r.CryptoSuite = "" },
		"missing channel": func(r *FileUploadCompleteRequest) { r.ChannelUUID = "" },
		"upload alias":    func(r *FileUploadCompleteRequest) { r.UploadID = "AR" },
		"rsa key":         func(r *FileUploadCompleteRequest) { r.EncContentKey = "AQ" },
		"iv size":         func(r *FileUploadCompleteRequest) { r.BaseIV = "AQ" },
		"kem alias":       func(r *FileUploadCompleteRequest) { r.KEMCiphertext = r.KEMCiphertext[:1493] + "B" },
		"salt alias":      func(r *FileUploadCompleteRequest) { r.KDFSalt = r.KDFSalt[:42] + "B" },
		"empty etag":      func(r *FileUploadCompleteRequest) { r.Chunks[0].ETag = `""` },
		"ambiguous etag":  func(r *FileUploadCompleteRequest) { r.Chunks[0].ETag = `""etag-0""` },
		"hash":            func(r *FileUploadCompleteRequest) { r.Chunks[0].CiphertextHash = strings.Repeat("A", 64) },
		"missing count":   func(r *FileUploadCompleteRequest) { r.ChunkCount = 0 },
		"wrong count":     func(r *FileUploadCompleteRequest) { r.ChunkCount = 3 },
		"bad total":       func(r *FileUploadCompleteRequest) { r.TotalCiphertextBytes++ },
		"bad size":        func(r *FileUploadCompleteRequest) { r.ChunkSizeBytes = 7 },
		"reordered":       func(r *FileUploadCompleteRequest) { r.Chunks[0], r.Chunks[1] = r.Chunks[1], r.Chunks[0] },
		"uneven":          func(r *FileUploadCompleteRequest) { r.Chunks[0].CiphertextBytes--; r.Chunks[1].CiphertextBytes++ },
	} {
		t.Run(name, func(t *testing.T) {
			req, _ := testPQ1Upload(t)
			mutate(&req)
			if err := req.Validate(); err == nil {
				t.Fatal("malformed pq1 upload accepted")
			}
		})
	}
	req, _ := testPQ1Upload(t)
	encoded, err := json.Marshal(FileUploadCompleteResponse{OK: true, CryptoSuite: CryptoSuitePQ1, FileRef: req.fileRef("opaque")})
	if err != nil || strings.Count(string(encoded), `"cryptoSuite":"MLKEM768-X25519"`) != 2 || strings.Contains(string(encoded), "encContentKey") {
		t.Fatal("invalid pq1 wire fields")
	}
	rsa := testCompleteUploadRequest()
	encoded, err = json.Marshal(rsa)
	if err != nil || string(encoded) != `{"uploadId":"upload-1","baseIv":"YmFzZS1pdg","encContentKey":"ZW5jLWtleQ","chunkSizeBytes":8,"totalPlaintextBytes":8,"totalCiphertextBytes":24,"chunks":[{"index":0,"etag":"etag-0","ciphertextBytes":24,"ciphertextHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}` {
		t.Fatalf("unexpected RSA wire encoding %s", encoded)
	}
	if err := rsa.fileRef("pq1." + strings.Repeat("a", 64)).Validate(); err == nil {
		t.Fatal("RSA reference to pq1 storage accepted")
	}
}

func TestPQ1ProxyAndPresignedTargets(t *testing.T) {
	ctx := context.Background()
	req, bodies := testPQ1Upload(t)
	fake := newFakeS3Server(t)
	store, server := newTestS3Store(t, fake)
	defer server.Close()
	id := fmt.Sprintf("pq1.%x", sha256.Sum256([]byte(req.UploadID)))
	ref := req.fileRef(id)
	for _, ttl := range []time.Duration{-time.Second, 0, time.Second - 1} {
		if _, err := store.PresignedUpload(ctx, req.UploadID, 0, 24, ttl); err == nil {
			t.Fatal("extended upload TTL")
		}
		if _, err := store.PresignedDownload(ctx, ref, 0, ttl); err == nil {
			t.Fatal("extended download TTL")
		}
	}
	const ttl = 2500 * time.Millisecond
	upload, err := store.PresignedUpload(ctx, req.UploadID, 0, 24, ttl)
	if err != nil {
		t.Fatal(err)
	}
	download, err := store.PresignedDownload(ctx, ref, 0, ttl)
	if err != nil {
		t.Fatal(err)
	}
	for raw, key := range map[string]string{upload: uploadObjectKey(id, 0), download: finalUploadObjectKey(id, 0)} {
		u, err := url.Parse(raw)
		if err != nil || u.Query().Get("X-Amz-Expires") != "2" || !strings.HasSuffix(u.Path, "/"+key) || strings.Contains(raw, req.UploadID) {
			t.Fatal("unexpected presigned target")
		}
	}
	if _, err := store.PutChunk(ctx, req.UploadID, 0, bytes.NewReader(bodies[0]), 24); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if _, ok := fake.objects[uploadObjectKey(id, 0)]; !ok {
		t.Fatal("proxy and presigned uploads target different keys")
	}
}

func TestPQ1HashFailureCannotAuthorizeCommit(t *testing.T) {
	ctx := context.Background()
	req, bodies := testPQ1Upload(t)
	fake := newFakeS3Server(t)
	id := seedPQ1Upload(t, fake, req, bodies)
	store, server := newTestS3Store(t, fake)
	defer server.Close()

	expected := req.Chunks[1].CiphertextHash
	req.Chunks[1].CiphertextHash = strings.Repeat("0", 64)
	if _, err := store.CompleteUpload(ctx, req); err == nil || !strings.Contains(err.Error(), "ciphertext mismatch") {
		t.Fatalf("expected ciphertext mismatch, got %v", err)
	}
	req.Chunks[1].CiphertextHash = expected
	if err := store.VerifyCompletedFile(ctx, req.ChannelUUID, req.fileRef(id)); err == nil {
		t.Fatal("released marker authorized a commit")
	}
	ref, err := store.CompleteUpload(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.VerifyCompletedFile(ctx, req.ChannelUUID, ref); err != nil {
		t.Fatal(err)
	}
}

func TestPQ1InitiateConstraints(t *testing.T) {
	req, _ := testPQ1Upload(t)
	id, session, err := uploadStorageID(req.UploadID)
	if err != nil || id != pq1StorageID(req.UploadID) || session.CryptoSuite != CryptoSuitePQ1 {
		t.Fatal("unexpected pq1 upload session")
	}
	for _, bad := range []FileUploadInitiateRequest{
		{CryptoSuite: "unknown", ChannelUUID: req.ChannelUUID, ChunkCount: 2, TotalCiphertextBytes: 45},
		{CryptoSuite: CryptoSuitePQ1, ChannelUUID: req.ChannelUUID, ChunkCount: 2, TotalCiphertextBytes: 33},
		{CryptoSuite: CryptoSuitePQ1, ChannelUUID: req.ChannelUUID, ChunkCount: 2, TotalCiphertextBytes: 1 << 53},
	} {
		if err := bad.Validate(); err == nil {
			t.Fatalf("invalid upload accepted: %+v", bad)
		}
	}
	legacy := []byte(`{"v":"1","channelUuid":"aaaaaaaaaaaaaaaaaaaaa","chunkCount":2,"totalCiphertextBytes":45,"issuedAt":1,"expiresAt":2,"nonce":"AQ"}`)
	token := base64.RawURLEncoding.EncodeToString(append(legacy, make([]byte, 1+sha256.Size)...))
	if id, _, err := uploadStorageID(token); err != nil || id != token {
		t.Fatal("changed legacy RSA upload path")
	}
}
