# Synthetic TLS test fixtures

Self-signed test-only material generated for loopback TLS tests. The CA
private key is **not** committed. These certificates secure nothing: they
exist so tests can prove TLS `servername` handling against a pinned IP
(good cert: SANs `DNS:model.local`, `IP:127.0.0.1`, `IP:::1`; wrong cert:
SAN `DNS:other.local` only). Never reuse outside `packages/ai/test`.
