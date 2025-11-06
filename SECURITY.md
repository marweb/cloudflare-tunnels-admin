# Security Features & Implementation

This document outlines all security features implemented in the Cloudflare Tunnels Admin Panel.

## Table of Contents

1. [Security Layers](#security-layers)
2. [Authentication & Authorization](#authentication--authorization)
3. [CSRF Protection](#csrf-protection)
4. [Input Validation & Sanitization](#input-validation--sanitization)
5. [Security Headers (Helmet.js)](#security-headers-helmetjs)
6. [Rate Limiting](#rate-limiting)
7. [Audit Logging](#audit-logging)
8. [XSS Protection](#xss-protection)
9. [Command Injection Prevention](#command-injection-prevention)
10. [Best Practices](#best-practices)

---

## Security Layers

The application implements multiple layers of security:

```
┌─────────────────────────────────────────┐
│         User Request                     │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  1. Helmet.js (Security Headers)        │
│     - CSP, HSTS, X-Frame-Options       │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  2. XSS-Clean (XSS Prevention)          │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  3. Input Sanitization                   │
│     - Remove null bytes, trim           │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  4. XSS Detection                        │
│     - Pattern matching                   │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  5. Command Injection Detection          │
│     - Sensitive field checking           │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  6. Rate Limiting                        │
│     - Auth: 5/15min, API: 100/min       │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  7. CSRF Protection                      │
│     - Token validation                   │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  8. Authentication Check                 │
│     - Session validation                 │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  9. Joi Schema Validation                │
│     - Business logic validation          │
└───────────────┬─────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────┐
│  10. Audit Logging                       │
│      - All critical actions logged       │
└───────────────┬─────────────────────────┘
                │
                ▼
        Application Logic
```

---

## Authentication & Authorization

### Password Security

- **Bcrypt Hashing**: All passwords are hashed using bcrypt with 10 rounds
- **Pre-hashed Support**: Accepts pre-hashed passwords in environment variables
- **No Plain Text**: Passwords are never stored in plain text

```javascript
// Password is automatically hashed at runtime
ADMIN_PASSWORD=mySecurePassword123

// Or use pre-hashed password (recommended)
ADMIN_PASSWORD=$2b$10$abc123...
```

### Session Management

- **Secure Sessions**: HttpOnly cookies, configurable secure flag
- **Session Expiration**: 24-hour session lifetime
- **Session Secret**: Configurable secret key (auto-generated if not set)

### Audit Trail

All authentication events are logged:
- Successful logins
- Failed login attempts
- Logout events
- Rate limit triggers

---

## CSRF Protection

### Implementation

CSRF (Cross-Site Request Forgery) protection is implemented using the `csurf` middleware:

- **Token Generation**: Unique CSRF token per session
- **Cookie-based**: Tokens stored in secure cookies
- **View Integration**: Tokens automatically added to `res.locals.csrfToken`
- **API Routes**: CSRF disabled for `/api/*` routes (use authentication instead)

### Usage in Forms

```html
<form method="POST" action="/some/action">
  <input type="hidden" name="_csrf" value="<%= csrfToken %>">
  <!-- form fields -->
</form>
```

### AJAX Requests

```javascript
fetch('/some/endpoint', {
  method: 'POST',
  headers: {
    'CSRF-Token': csrfToken,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify(data)
});
```

---

## Input Validation & Sanitization

### Three-Layer Approach

1. **Sanitization** (`middleware/sanitize.js`)
   - Remove null bytes
   - Trim whitespace
   - Deep sanitization of nested objects

2. **XSS Detection** (`middleware/sanitize.js`)
   - Pattern-based detection
   - Blocks: `<script>`, `javascript:`, event handlers, iframes
   - Logged and rejected

3. **Joi Validation** (`utils/validation.js`)
   - Schema-based validation
   - Type checking
   - Business logic rules

### Example

```javascript
// Sanitization removes dangerous chars
"<script>alert('xss')</script>" → Blocked by XSS detection

// Validation ensures correct format
tunnelName: "my-tunnel" ✓
tunnelName: "my tunnel!" ✗ (only alphanumeric, hyphens, underscores)
```

---

## Security Headers (Helmet.js)

Helmet.js sets various HTTP headers for security:

### Content Security Policy (CSP)

```javascript
{
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", "'unsafe-inline'"], // EJS templates
  styleSrc: ["'self'", "'unsafe-inline'"],
  connectSrc: ["'self'", "ws:", "wss:"], // WebSockets
  objectSrc: ["'none'"],
  frameSrc: ["'none'"]
}
```

### HSTS (HTTP Strict Transport Security)

- **Max Age**: 1 year
- **Include Subdomains**: Yes
- **Preload**: Enabled

### Other Headers

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `X-XSS-Protection: 1; mode=block`
- `Referrer-Policy: strict-origin-when-cross-origin`

---

## Rate Limiting

### Authentication Routes

- **Window**: 15 minutes
- **Max Requests**: 5
- **Applies To**: `/auth/*`
- **Response**: 429 Too Many Requests
- **Audit**: Logged to audit trail

### API Routes

- **Window**: 1 minute
- **Max Requests**: 100
- **Applies To**: `/api/*`
- **Response**: 429 Too Many Requests

### Custom Handler

Rate limit events trigger audit logging:

```javascript
handler: (req, res) => {
  auditAuth.rateLimited(req);
  res.status(429).json({ error: 'Too many requests' });
}
```

---

## Audit Logging

### What is Logged

**Authentication Events:**
- Login success/failure (with username, IP, timestamp)
- Logout events
- Rate limit triggers

**Tunnel Operations:**
- Tunnel creation (name, config, user)
- Tunnel deletion
- Tunnel start/stop
- Auto-start enable/disable

**System Operations:**
- Cloudflared installation
- Terminal command execution (allowed/blocked)

**Security Events:**
- CSRF token failures
- XSS attempts
- Command injection attempts
- Unauthorized access attempts

### Log Storage

- **Location**: `LOG_DIR/audit/`
- **Files**:
  - `audit.log` - All audit events
  - `security.log` - Security events only (warnings/errors)
- **Format**: JSON (structured logging)
- **Rotation**: 10MB max size, 10 files retained

### Log Format

```json
{
  "event": "auth.login.success",
  "timestamp": "2025-01-15T10:30:45.123Z",
  "username": "admin",
  "request": {
    "ip": "192.168.1.100",
    "userAgent": "Mozilla/5.0...",
    "method": "POST",
    "url": "/auth/login"
  }
}
```

---

## XSS Protection

### Multi-Layer Defense

1. **xss-clean Middleware**
   - Automatic sanitization of request data
   - Removes dangerous HTML/JS

2. **Custom Detection**
   - Pattern-based XSS detection
   - Checks: `<script>`, `javascript:`, event handlers
   - Blocks and logs attempts

3. **CSP Headers**
   - Restricts inline script execution
   - Whitelist-based policy

### Detected Patterns

```javascript
const XSS_PATTERNS = [
  /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi,
  /javascript:/gi,
  /on\w+\s*=/gi, // onclick=, onload=, etc.
  /<iframe/gi,
  /<object/gi,
  /eval\(/gi
];
```

---

## Command Injection Prevention

### Whitelist Approach

Terminal commands use a strict whitelist:

```javascript
const allowedCommands = [
  'cloudflared tunnel login',
  'cloudflared tunnel list',
  'cloudflared version',
  'whoami',
  'pwd'
];
```

### Detection Patterns

```javascript
const COMMAND_INJECTION_PATTERNS = [
  /[;&|`$()]/g,    // Command separators
  /\.\.\//g,       // Path traversal
  /\/etc\//gi,     // System directories
  /\/proc\//gi,
  /\/sys\//gi
];
```

### Audit Trail

All command attempts (allowed and blocked) are logged:

```javascript
auditSystem.terminalCommand(command, allowed, req);
```

---

## Best Practices

### For Administrators

1. **Change Default Credentials**
   ```bash
   # Generate bcrypt hash
   node -e "console.log(require('bcryptjs').hashSync('YourSecurePassword', 10))"

   # Set in .env
   ADMIN_PASSWORD=$2b$10$...
   ```

2. **Set Strong Session Secret**
   ```bash
   # Generate random secret
   node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"

   # Set in .env
   SESSION_SECRET=abc123...
   ```

3. **Enable HTTPS in Production**
   ```javascript
   // In .env
   NODE_ENV=production

   // Update session config
   cookie: { secure: true }
   ```

4. **Monitor Audit Logs**
   ```bash
   # Watch security events
   tail -f /home/appuser/logs/audit/security.log | jq

   # Check failed logins
   grep "auth.login.failed" /home/appuser/logs/audit/audit.log
   ```

5. **Regular Updates**
   ```bash
   # Check for vulnerable dependencies
   npm audit

   # Update dependencies
   npm update
   ```

### For Developers

1. **Always Use Audit Logging**
   ```javascript
   const { auditTunnel } = require('../utils/auditLogger');

   // Log critical operations
   auditTunnel.create(name, config, req);
   ```

2. **Validate All Input**
   ```javascript
   const { validate, schemas } = require('../utils/validation');

   router.post('/endpoint', validate(schemas.mySchema), handler);
   ```

3. **Use Prepared Statements**
   - Never concatenate user input into commands
   - Use parameterized queries for database operations

4. **Sanitize Output**
   - Use templating engines (EJS) properly
   - Escape user-generated content

5. **Test Security**
   - Test with malicious input
   - Verify rate limits
   - Check audit logs

---

## Security Checklist

### Before Production

- [ ] Change default admin credentials
- [ ] Set SESSION_SECRET environment variable
- [ ] Enable HTTPS (set `secure: true` in session cookies)
- [ ] Configure firewall rules
- [ ] Set up log monitoring/alerting
- [ ] Enable log rotation
- [ ] Review and adjust rate limits
- [ ] Test CSRF protection
- [ ] Verify audit logging works
- [ ] Run `npm audit` and fix vulnerabilities

### Regular Maintenance

- [ ] Monitor audit logs weekly
- [ ] Review failed login attempts
- [ ] Check for unusual patterns
- [ ] Update dependencies monthly
- [ ] Review rate limit effectiveness
- [ ] Rotate log files
- [ ] Backup audit logs
- [ ] Test disaster recovery

---

## Incident Response

### If Security Breach Detected

1. **Immediate Actions**
   - Disable affected user accounts
   - Reset all passwords
   - Rotate session secrets
   - Review audit logs for extent of breach

2. **Investigation**
   - Check `audit.log` for suspicious activity
   - Review `security.log` for attack patterns
   - Identify compromised resources

3. **Recovery**
   - Apply security patches
   - Update credentials
   - Strengthen affected areas
   - Document lessons learned

4. **Prevention**
   - Implement additional monitoring
   - Adjust rate limits if needed
   - Update security documentation
   - Train team on security practices

---

## References

- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- [Helmet.js Documentation](https://helmetjs.github.io/)
- [CSRF Protection Best Practices](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [Node.js Security Best Practices](https://nodejs.org/en/docs/guides/security/)

---

## Contact

For security issues, please contact the development team immediately. Do not disclose security vulnerabilities publicly.
