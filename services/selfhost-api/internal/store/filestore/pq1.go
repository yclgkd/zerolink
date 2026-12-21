package filestore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"

	"github.com/minio/minio-go/v7"
)

const (
	CryptoSuitePQ1               = "MLKEM768-X25519"
	pq1StoragePrefix             = "pq1."
	uploadCompletionFileMetadata = "zerolink-file-fingerprint"
	maxSafeInteger               = 1<<53 - 1
	maxPQ1ChunkCount             = 1 << 32
	gcmTagSize                   = 16
)

var storageKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_./-]+$`)

func isCanonicalBase64URL(value string) bool {
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	return err == nil && len(decoded) != 0 && base64.RawURLEncoding.EncodeToString(decoded) == value
}

func canonicalBytes(value string, size int) bool {
	return len(value) == base64.RawURLEncoding.EncodedLen(size) && isCanonicalBase64URL(value)
}

func validETag(value string) bool {
	tag := normalizeETag(value)
	return tag != "" && (value == tag || value == `"`+tag+`"`) &&
		!strings.ContainsAny(tag, "\"\r\n") && strings.TrimSpace(tag) == tag
}

// The HTTP authorizer authenticates and expires the signed session before
// dispatch. Read its claims to bind the same file on proxy and presigned paths.
// Legacy opaque IDs and signed RSA sessions keep their original storage keys.
func uploadStorageID(uploadID string) (string, FileUploadInitiateRequest, error) {
	var session FileUploadInitiateRequest
	raw, err := base64.RawURLEncoding.DecodeString(uploadID)
	if err != nil || len(raw) == 0 {
		return "", session, errors.New("uploadId must be base64url")
	}
	payload, signature, ok := bytes.Cut(raw, []byte{0})
	if !ok || len(signature) != sha256.Size {
		return uploadID, session, nil
	}
	if err := json.Unmarshal(payload, &session); err != nil {
		return "", session, errors.New("invalid upload session")
	}
	if session.CryptoSuite == "" {
		return uploadID, session, nil
	}
	if err := session.Validate(); err != nil {
		return "", session, err
	}
	if base64.RawURLEncoding.EncodeToString(raw) != uploadID {
		return "", session, errors.New("noncanonical upload session")
	}
	return pq1StorageID(uploadID), session, nil
}

// Never persist the pq1 bearer token in a file reference or pass it to S3.
func pq1StorageID(uploadID string) string {
	digest := sha256.Sum256([]byte(uploadID))
	return pq1StoragePrefix + hex.EncodeToString(digest[:])
}

func (ref MultipartFileRef) validatePQ1() error {
	if ref.EncContentKey != "" || !canonicalBytes(ref.BaseIV, 12) ||
		!canonicalBytes(ref.KEMCiphertext, 1120) || !canonicalBytes(ref.KDFSalt, 32) {
		return errors.New("invalid pq1 file encryption material")
	}
	if int64(ref.ChunkCount) > maxPQ1ChunkCount || ref.ChunkSizeBytes > maxSafeInteger ||
		ref.TotalPlaintextBytes > maxSafeInteger || ref.TotalCiphertextBytes > maxSafeInteger ||
		int64(ref.ChunkCount) != 1+(ref.TotalPlaintextBytes-1)/ref.ChunkSizeBytes ||
		ref.TotalCiphertextBytes != ref.TotalPlaintextBytes+gcmTagSize*int64(ref.ChunkCount) {
		return errors.New("invalid pq1 file dimensions")
	}
	seen := make(map[string]struct{}, len(ref.Chunks))
	remaining := ref.TotalPlaintextBytes
	for i, chunk := range ref.Chunks {
		plaintextBytes := min(ref.ChunkSizeBytes, remaining)
		if chunk.CiphertextBytes != plaintextBytes+gcmTagSize {
			return fmt.Errorf("chunk %d ciphertext bytes mismatch", i)
		}
		remaining -= plaintextBytes
		if _, duplicate := seen[chunk.StorageKey]; duplicate || !storageKeyPattern.MatchString(chunk.StorageKey) {
			return fmt.Errorf("invalid chunk %d storage key", i)
		}
		seen[chunk.StorageKey] = struct{}{}
	}
	return nil
}

func (req FileUploadCompleteRequest) fileRef(uploadID string) MultipartFileRef {
	ref := MultipartFileRef{
		CryptoSuite:          req.CryptoSuite,
		StorageBackend:       FileStorageBackendS3,
		ChunkSizeBytes:       req.ChunkSizeBytes,
		ChunkCount:           len(req.Chunks),
		TotalPlaintextBytes:  req.TotalPlaintextBytes,
		TotalCiphertextBytes: req.TotalCiphertextBytes,
		BaseIV:               req.BaseIV,
		EncContentKey:        req.EncContentKey,
		KEMCiphertext:        req.KEMCiphertext,
		KDFSalt:              req.KDFSalt,
		Chunks:               make([]MultipartFileRefChunk, len(req.Chunks)),
	}
	for i, chunk := range req.Chunks {
		ref.Chunks[i] = MultipartFileRefChunk{
			Index:           chunk.Index,
			StorageKey:      finalUploadObjectKey(uploadID, chunk.Index),
			CiphertextBytes: chunk.CiphertextBytes,
			CiphertextHash:  chunk.CiphertextHash,
		}
	}
	return ref
}

func (s *Store) verifyCiphertext(ctx context.Context, chunk MultipartFileRefChunk) error {
	body, err := s.GetChunk(ctx, chunk.StorageKey)
	if err != nil {
		return err
	}
	defer body.Close()
	digest := sha256.New()
	n, err := io.Copy(digest, io.LimitReader(body, chunk.CiphertextBytes+1))
	if err != nil {
		return fmt.Errorf("read finalized chunk %d: %w", chunk.Index, err)
	}
	if n != chunk.CiphertextBytes || hex.EncodeToString(digest.Sum(nil)) != chunk.CiphertextHash {
		return fmt.Errorf("finalized chunk %d ciphertext mismatch", chunk.Index)
	}
	return nil
}

// Bind the verified bytes to the final ETags, so commit can recheck object
// identity without downloading the entire file a second time.
func completedFileFingerprint(channelUUID string, ref MultipartFileRef, finalETags []string) (string, error) {
	if ref.CryptoSuite == "" {
		return "", nil
	}
	for _, etag := range finalETags {
		if !validETag(etag) {
			return "", errors.New("missing or invalid final object etag")
		}
	}
	encoded, err := json.Marshal(struct {
		ChannelUUID string
		Ref         MultipartFileRef
		ETags       []string
	}{channelUUID, ref, finalETags})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:]), nil
}

func (s *Store) verifyFinalObjects(ctx context.Context, channelUUID string, ref MultipartFileRef, expected string) error {
	etags := make([]string, len(ref.Chunks))
	for i, chunk := range ref.Chunks {
		stat, err := s.client.StatObject(ctx, s.bucket, chunk.StorageKey, minio.StatObjectOptions{})
		if err != nil {
			if isObjectNotFound(err) {
				return ErrUploadInProgress
			}
			return fmt.Errorf("stat finalized chunk %d: %w", i, err)
		}
		if stat.Size != chunk.CiphertextBytes {
			return fmt.Errorf("finalized chunk %d ciphertext bytes mismatch", i)
		}
		etags[i] = normalizeETag(stat.ETag)
	}
	actual, err := completedFileFingerprint(channelUUID, ref, etags)
	if err != nil {
		return err
	}
	if actual != expected {
		return errUploadCompletionMismatch
	}
	return nil
}

// VerifyCompletedFile checks that all pq1 objects were finalized together
// for this channel and that the proposed reference still matches them.
func (s *Store) VerifyCompletedFile(ctx context.Context, channelUUID string, ref MultipartFileRef) error {
	if !isChannelUUID(channelUUID) || ref.CryptoSuite != CryptoSuitePQ1 || ref.StorageBackend != FileStorageBackendS3 {
		return errors.New("invalid pq1 file ownership")
	}
	if err := ref.Validate(); err != nil {
		return err
	}
	id, _, ok := strings.Cut(strings.TrimPrefix(ref.Chunks[0].StorageKey, chunkObjectPrefix+"/"), "/")
	if !ok || !strings.HasPrefix(id, pq1StoragePrefix) || !isHexString(strings.TrimPrefix(id, pq1StoragePrefix), 64) {
		return errors.New("invalid pq1 upload key")
	}
	for i, chunk := range ref.Chunks {
		if chunk.StorageKey != finalUploadObjectKey(id, i) {
			return errors.New("invalid finalized upload key")
		}
	}
	info, err := s.client.StatObject(ctx, s.bucket, completionObjectKey(id), minio.StatObjectOptions{})
	if err != nil {
		return fmt.Errorf("stat upload completion marker: %w", err)
	}
	marker, ok := parseUploadCompletionMarker(info)
	fingerprint := uploadCompletionMetadataValue(info, uploadCompletionFileMetadata)
	if !ok || marker.state != uploadCompletionCompleted || !isHexString(fingerprint, 64) {
		return errUploadCompletionMismatch
	}
	return s.verifyFinalObjects(ctx, channelUUID, ref, fingerprint)
}
