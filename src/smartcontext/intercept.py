"""HTTPS forward proxy that hands Claude Code's api.anthropic.com traffic to Smart Context.

The Claude desktop app starts its Claude Code sessions with ANTHROPIC_BASE_URL pinned
to https://api.anthropic.com and ignores every settings file that tries to change it
(user settings, managed settings: both tested 2026-11-29). Claude Code does honour a
standard HTTPS proxy, though. Pointed at this one, it sends a CONNECT for each host:

* ``api.anthropic.com:443``: answered with a certificate signed by a CA made on this
  machine (trusted through NODE_EXTRA_CA_CERTS, so only processes given that variable
  trust it). The decrypted HTTP is piped, byte for byte, to Smart Context on
  127.0.0.1:4711, which already serves every API path (trimming /v1/messages,
  passing the rest through). Streaming, keep-alive and request bodies are untouched
  because nothing is parsed. If Smart Context is not listening, the same bytes go
  straight to the real api.anthropic.com instead (fail open).
* every other host: a plain tunnel; the bytes are never decrypted.

The CA's private key never leaves %USERPROFILE%\\.smartcontext\\intercept and the CA
can only vouch for the hosts in INTERCEPT_HOSTS (a name constraint), so a leaked key
could not be used to impersonate any other site.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import logging
import os
import ssl
from pathlib import Path
from urllib.parse import urlsplit

log = logging.getLogger("smartcontext.intercept")

INTERCEPT_HOSTS = ("api.anthropic.com",)
DEFAULT_DIR = Path.home() / ".smartcontext" / "intercept"
HEAD_LIMIT = 64 * 1024


# ---------------------------------------------------------------- certificates


def ensure_certs(directory: Path = DEFAULT_DIR) -> tuple[Path, Path, Path]:
    """Create the local CA and the leaf certificate if missing or near expiry.

    Returns (ca_cert, leaf_cert, leaf_key) paths. The CA lasts 10 years; the leaf
    is reissued when under 30 days remain.
    """
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    directory.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass
    ca_cert_path = directory / "ca.pem"
    ca_key_path = directory / "ca-key.pem"
    leaf_cert_path = directory / "leaf.pem"
    leaf_key_path = directory / "leaf-key.pem"
    now = dt.datetime.now(dt.timezone.utc)

    def write_key(path: Path, key) -> None:
        path.write_bytes(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass

    if ca_cert_path.exists() and ca_key_path.exists():
        ca_cert = x509.load_pem_x509_certificate(ca_cert_path.read_bytes())
        ca_key = serialization.load_pem_private_key(ca_key_path.read_bytes(), None)
    else:
        ca_key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Smart Context local interception CA")])
        ca_cert = (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(name)
            .public_key(ca_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(days=1))
            .not_valid_after(now + dt.timedelta(days=3650))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(
                x509.KeyUsage(
                    digital_signature=True, key_cert_sign=True, crl_sign=True,
                    content_commitment=False, key_encipherment=False, data_encipherment=False,
                    key_agreement=False, encipher_only=False, decipher_only=False,
                ),
                critical=True,
            )
            .add_extension(
                x509.NameConstraints(
                    permitted_subtrees=[x509.DNSName(h) for h in INTERCEPT_HOSTS], excluded_subtrees=None
                ),
                critical=True,
            )
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
            .sign(ca_key, hashes.SHA256())
        )
        write_key(ca_key_path, ca_key)
        ca_cert_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))
        leaf_cert_path.unlink(missing_ok=True)  # a new CA invalidates the old leaf

    if leaf_cert_path.exists() and leaf_key_path.exists():
        leaf = x509.load_pem_x509_certificate(leaf_cert_path.read_bytes())
        if leaf.not_valid_after_utc - now > dt.timedelta(days=30):
            return ca_cert_path, leaf_cert_path, leaf_key_path

    leaf_key = ec.generate_private_key(ec.SECP256R1())
    leaf = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, INTERCEPT_HOSTS[0])]))
        .issuer_name(ca_cert.subject)
        .public_key(leaf_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(h) for h in INTERCEPT_HOSTS]), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_cert.public_key()), critical=False
        )
        .sign(ca_key, hashes.SHA256())
    )
    write_key(leaf_key_path, leaf_key)
    # Serve the chain (leaf + CA) so clients can build the path without guessing.
    leaf_cert_path.write_bytes(
        leaf.public_bytes(serialization.Encoding.PEM) + ca_cert.public_bytes(serialization.Encoding.PEM)
    )
    return ca_cert_path, leaf_cert_path, leaf_key_path


# ---------------------------------------------------------------------- proxy


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, OSError, ssl.SSLError):
        pass


async def _splice(
    a: tuple[asyncio.StreamReader, asyncio.StreamWriter],
    b: tuple[asyncio.StreamReader, asyncio.StreamWriter],
) -> None:
    """Copy both ways until either side closes, then close both."""
    tasks = [asyncio.create_task(_pipe(a[0], b[1])), asyncio.create_task(_pipe(b[0], a[1]))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for t in tasks:
            t.cancel()
        for w in (a[1], b[1]):
            try:
                w.close()
            except Exception:
                pass


def _split_host_port(target: str, default_port: int) -> tuple[str, int]:
    if target.startswith("["):
        host, _, rest = target[1:].partition("]")
        return host, int(rest[1:]) if rest.startswith(":") else default_port
    host, sep, port = target.rpartition(":")
    if sep and port.isdigit():
        return host, int(port)
    return target, default_port


class InterceptProxy:
    def __init__(self, sc_host: str = "127.0.0.1", sc_port: int = 4711, cert_dir: Path = DEFAULT_DIR):
        _, leaf_cert, leaf_key = ensure_certs(cert_dir)
        self.server_ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        self.server_ctx.load_cert_chain(leaf_cert, leaf_key)
        self.server_ctx.set_alpn_protocols(["http/1.1"])  # bytes are piped to an HTTP/1.1 server
        self.upstream_ctx = ssl.create_default_context()
        self.upstream_ctx.set_alpn_protocols(["http/1.1"])
        self.sc_host, self.sc_port = sc_host, sc_port
        self.counts = {"smart_context": 0, "direct_fallback": 0, "tunnel": 0}

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=30)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
            writer.close()
            return
        line = head.split(b"\r\n", 1)[0].decode("latin-1")
        parts = line.split(" ")
        if len(parts) != 3:
            await self._reply(writer, 400, "Bad Request")
            return
        method, target, _version = parts
        try:
            if method.upper() == "CONNECT":
                host, port = _split_host_port(target, 443)
                if port == 443 and host.lower() in INTERCEPT_HOSTS:
                    await self._intercept(reader, writer, host.lower())
                else:
                    await self._tunnel(reader, writer, host, port)
            else:
                await self._forward_plain(reader, writer, head, method, target)
        except Exception:
            log.exception("proxy connection failed (%s %s)", method, target)
            writer.close()

    async def _reply(self, writer: asyncio.StreamWriter, code: int, reason: str) -> None:
        try:
            writer.write(f"HTTP/1.1 {code} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
            await writer.drain()
        finally:
            writer.close()

    async def _tunnel(self, reader, writer, host: str, port: int) -> None:
        try:
            up = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=15)
        except (OSError, asyncio.TimeoutError):
            await self._reply(writer, 502, "Bad Gateway")
            return
        writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        await writer.drain()
        self.counts["tunnel"] += 1
        await _splice((reader, writer), up)

    async def _forward_plain(self, reader, writer, head: bytes, method: str, target: str) -> None:
        """Absolute-form http:// request (rare; Claude Code only uses https)."""
        url = urlsplit(target)
        if url.scheme != "http" or not url.hostname:
            await self._reply(writer, 400, "Bad Request")
            return
        try:
            up = await asyncio.wait_for(asyncio.open_connection(url.hostname, url.port or 80), timeout=15)
        except (OSError, asyncio.TimeoutError):
            await self._reply(writer, 502, "Bad Gateway")
            return
        path = (url.path or "/") + (f"?{url.query}" if url.query else "")
        rest = head.split(b"\r\n", 1)[1]
        up[1].write(f"{method} {path} HTTP/1.1\r\n".encode("latin-1") + rest)
        await up[1].drain()
        await _splice((reader, writer), up)

    async def _intercept(self, reader, writer, host: str) -> None:
        writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        await writer.drain()
        try:
            await writer.start_tls(self.server_ctx)
        except (ssl.SSLError, ConnectionError, OSError) as exc:
            # Usually a client that does not trust the local CA (no NODE_EXTRA_CA_CERTS).
            log.warning("TLS handshake for %s failed: %s", host, exc)
            writer.close()
            return
        try:
            up = await asyncio.wait_for(asyncio.open_connection(self.sc_host, self.sc_port), timeout=3)
            self.counts["smart_context"] += 1
            route = "smart context"
        except (OSError, asyncio.TimeoutError):
            up = await asyncio.wait_for(
                asyncio.open_connection(host, 443, ssl=self.upstream_ctx, server_hostname=host), timeout=15
            )
            self.counts["direct_fallback"] += 1
            route = "direct (Smart Context not listening)"
        log.info("%s -> %s (totals %s)", host, route, self.counts)
        await _splice((reader, writer), up)


async def serve(host: str = "127.0.0.1", port: int = 4712, sc_port: int = 4711) -> None:
    proxy = InterceptProxy(sc_port=sc_port)
    server = await asyncio.start_server(proxy.handle, host, port, limit=HEAD_LIMIT)
    log.info("intercept proxy on %s:%d, %s -> 127.0.0.1:%d", host, port, ", ".join(INTERCEPT_HOSTS), sc_port)
    async with server:
        await server.serve_forever()
