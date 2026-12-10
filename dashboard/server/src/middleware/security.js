const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

export function isLocalhostOrigin(origin) {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return LOCALHOST_HOSTNAMES.has(host);
  } catch {
    return false;
  }
}

export function securityHeadersMiddleware(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
}

export function localhostOriginGuard(req, res, next) {
  if (MUTATING_METHODS.has(req.method)) {
    const origin = req.headers?.origin;
    if (!isLocalhostOrigin(origin)) {
      res.status(403).json({ error: "Cross-origin request rejected" });
      return;
    }
  }
  next();
}
