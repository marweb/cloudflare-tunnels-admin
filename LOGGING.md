# Logging System Documentation

This document describes the comprehensive logging system implemented in the Cloudflare Tunnels Admin Panel.

## Table of Contents

1. [Overview](#overview)
2. [Log Directory Structure](#log-directory-structure)
3. [Log Types](#log-types)
4. [Web-Based Log Viewer](#web-based-log-viewer)
5. [Configuration](#configuration)
6. [Docker Integration](#docker-integration)
7. [Log Rotation](#log-rotation)
8. [API Reference](#api-reference)
9. [Best Practices](#best-practices)

---

## Overview

The logging system provides:
- **Centralized Logging**: All logs default to a writable `./logs` folder in the project root (or `LOG_DIR` if set) that is created automatically at startup
- **Categorized Logs**: Application, Audit, and Tunnel logs
- **Web Interface**: View, search, and stream logs in real-time
- **Auto-Rotation**: 10MB max file size with retention
- **Structured Logging**: JSON format for easy parsing

---

## Log Directory Structure

```
./logs/
├── combined.log          # All application logs
├── error.log             # Error-level logs only
├── audit/
│   ├── audit.log         # All audit events
│   └── security.log      # Security events only
└── cloudflared/
    ├── cloudflared-tunnel1.log
    └── cloudflared-tunnel2.log
```

### Directory Creation

- The application **automatically creates** the default log directories (`LOG_DIR` and `AUDIT_LOG_DIR`) on startup.
- A startup message prints the resolved paths (e.g., `LOG_DIR resolved to: /app/logs`) unless `SUPPRESS_LOG_PATH_INFO` is set.
- You can override locations with the `LOG_DIR` and `AUDIT_LOG_DIR` environment variables.

---

## Log Types

### 1. Application Logs

**Location**: `$LOG_DIR/combined.log` (default: `<project_root>/logs/combined.log`)

**Contains**:
- Application startup/shutdown
- HTTP requests
- General application events
- Non-critical errors

**Format**:
```json
{
  "timestamp": "2025-01-15 10:30:45",
  "level": "info",
  "message": "Tunnel started successfully",
  "service": "cloudflare-tunnel-admin",
  "tunnelName": "my-tunnel"
}
```

### 2. Error Logs

**Location**: `$LOG_DIR/error.log` (default: `<project_root>/logs/error.log`)

**Contains**:
- Application errors
- Exception stack traces
- Critical failures
- System errors

**Format**: Same as application logs, error level only

### 3. Audit Logs

**Location**: `$AUDIT_LOG_DIR/audit.log` (default: `<project_root>/logs/audit/audit.log`)

**Contains**:
- Authentication events
- Tunnel operations (create, delete, start, stop)
- System operations
- Security events

**Format**:
```json
{
  "event": "tunnel.create",
  "timestamp": "2025-01-15T10:30:45.123Z",
  "tunnelName": "my-tunnel",
  "hostname": "example.com",
  "port": 8080,
  "request": {
    "ip": "192.168.1.100",
    "userAgent": "Mozilla/5.0...",
    "method": "POST",
    "url": "/api/tunnels",
    "session": {
      "authenticated": true,
      "username": "admin"
    }
  }
}
```

### 4. Security Logs

**Location**: `$AUDIT_LOG_DIR/security.log` (default: `<project_root>/logs/audit/security.log`)

**Contains**:
- Failed login attempts
- CSRF violations
- XSS attempts
- Command injection attempts
- Rate limiting triggers
- Unauthorized access

**Format**: Same as audit logs, security events only

### 5. Tunnel Logs

**Location**: `$LOG_DIR/cloudflared/cloudflared-{tunnelname}.log` (default: `<project_root>/logs/cloudflared/cloudflared-{tunnelname}.log`)

**Contains**:
- Cloudflared daemon output
- Tunnel connection status
- Traffic logs
- Tunnel-specific errors

**Format**: Plain text from cloudflared

---

## Web-Based Log Viewer

### Accessing the Log Viewer

Navigate to: `http://your-server:3033/logs`

### Features

#### 1. **Log Dashboard**
- Overview of all log files
- File sizes and last modified times
- Audit log summary (last 24 hours)
- Quick links to view/stream/download

#### 2. **Log Viewer**
- View last N lines (50, 100, 200, 500, 1000)
- Syntax highlighting by log level
- Search functionality
- Auto-refresh (every 5 seconds)
- Download logs

#### 3. **Real-Time Streaming**
- Live log tail
- Color-coded by severity
- Auto-scroll option
- Line counter
- Start/stop controls

### Screenshots

#### Dashboard
Shows all available logs categorized by type with quick access buttons.

#### Viewer
Interactive log viewer with search and refresh capabilities.

#### Stream
Real-time log streaming with live updates.

---

## Configuration

### Environment Variables

```bash
# Log directory (default: <project_root>/logs)
LOG_DIR=/path/to/project/logs

# Audit log directory (default: $LOG_DIR/audit)
AUDIT_LOG_DIR=/path/to/project/logs/audit

# Log level: error, warn, info, debug (default: info)
LOG_LEVEL=info

# Node environment
NODE_ENV=production
```

### Log Levels

1. **error**: Critical errors that need immediate attention
2. **warn**: Warning messages, potential issues
3. **info**: General informational messages (default)
4. **debug**: Detailed debug information (development only)

### Changing Log Level

```bash
# In .env file
LOG_LEVEL=debug

# Or as environment variable
export LOG_LEVEL=debug

# Restart application
npm restart
```

---

## Docker Integration

### Dockerfile Configuration

The app no longer requires privileged directories. The default `LOG_DIR` (`/app/logs` inside the container) is created automatically on startup, so the Dockerfile does not need to pre-create `/var/log/*` folders.

### Docker Compose Volume Mounting

To persist logs outside the container:

```yaml
services:
  tunnel-admin:
    image: cloudflare-tunnel-admin
    volumes:
      # Persist logs outside the container
      - ./logs:/app/logs
    environment:
      - LOG_DIR=/app/logs
```

### Accessing Logs from Host

```bash
# View logs from host machine
tail -f ./logs/combined.log

# View audit logs
tail -f ./logs/audit/audit.log

# Search logs
grep "error" ./logs/combined.log

# View specific tunnel logs
tail -f ./logs/cloudflared/cloudflared-mytunnel.log
```

---

## Log Rotation

### Automatic Rotation

Logs are automatically rotated by Winston when they reach:
- **Max Size**: 10MB
- **Max Files**: 10 (combined), 5 (errors)
- **Naming**: `combined.log`, `combined.log.1`, `combined.log.2`, etc.

### Manual Cleanup

Clean up old logs (older than 30 days):

```javascript
const { cleanupOldLogs } = require('./utils/logMonitor');

// Clean logs older than 30 days
await cleanupOldLogs(30);
```

### Cron Job for Cleanup

Add to crontab for automatic cleanup:

```bash
# Clean logs weekly
0 0 * * 0 node -e "require('./utils/logMonitor').cleanupOldLogs(30)"
```

---

## API Reference

### Get Available Logs

```http
GET /logs/api/content/:category/:name?lines=100
```

**Response**:
```json
{
  "success": true,
  "lines": ["log line 1", "log line 2"],
  "count": 2,
  "file": "Application - Combined"
}
```

### Search Logs

```http
POST /logs/api/search
Content-Type: application/json

{
  "category": "application",
  "name": "combined",
  "pattern": "error",
  "lines": 100
}
```

**Response**:
```json
{
  "success": true,
  "pattern": "error",
  "results": ["error line 1", "error line 2"],
  "count": 2
}
```

### Get Log Statistics

```http
GET /logs/api/stats/:category/:name
```

**Response**:
```json
{
  "success": true,
  "stats": {
    "size": 1048576,
    "sizeFormatted": "1.00 MB",
    "lines": 5000,
    "modified": "2025-01-15T10:30:00.000Z",
    "created": "2025-01-01T00:00:00.000Z",
    "firstEntry": "2025-01-01 00:00:00",
    "lastEntry": "2025-01-15 10:30:00"
  }
}
```

### Get Audit Summary

```http
GET /logs/api/audit-summary?hours=24
```

**Response**:
```json
{
  "success": true,
  "period": "Last 24 hours",
  "events": {
    "total": 150,
    "authentication": {
      "success": 10,
      "failed": 2,
      "logout": 8
    },
    "tunnels": {
      "create": 3,
      "delete": 1,
      "start": 15,
      "stop": 10
    },
    "security": {
      "xss": 0,
      "csrf": 0,
      "injection": 0,
      "unauthorized": 1
    }
  }
}
```

### Download Log File

```http
GET /logs/download/:category/:name
```

Downloads the log file to your computer.

---

## Best Practices

### 1. **Regular Monitoring**

Check logs daily for:
- Error patterns
- Security events
- Performance issues
- Unusual activity

### 2. **Log Levels in Production**

- **Production**: Use `LOG_LEVEL=info` or `LOG_LEVEL=warn`
- **Development**: Use `LOG_LEVEL=debug`
- **Never use debug level in production** (performance impact)

### 3. **Disk Space Management**

Monitor disk space:
```bash
# Check log directory size (defaults to ./logs when LOG_DIR is unset)
du -sh "${LOG_DIR:-$(pwd)/logs}"

# Find large log files
find "${LOG_DIR:-$(pwd)/logs}" -type f -size +10M

# Clean old logs
node -e "require('./utils/logMonitor').cleanupOldLogs(30)"
```

### 4. **Security**

- **Restrict Access**: Only authenticated users can view logs
- **No Sensitive Data**: Logs are sanitized (passwords, keys removed)
- **Audit Trail**: All log access is tracked

### 5. **Alerting**

Set up alerts for:
- Multiple failed login attempts
- XSS/injection attempts
- Application errors
- Disk space low

### 6. **Backup**

Regular log backups:
```bash
# Backup logs
tar -czf logs-backup-$(date +%Y%m%d).tar.gz "${LOG_DIR:-$(pwd)/logs}"

# Archive old logs
find "${LOG_DIR:-$(pwd)/logs}" -name "*.log.*" -mtime +7 -exec gzip {} \;
```

### 7. **Performance**

- Don't log excessively in hot paths
- Use appropriate log levels
- Enable auto-rotation
- Clean old logs regularly

---

## Troubleshooting

### Logs Not Appearing

1. Check directory permissions:
```bash
ls -la "${LOG_DIR:-$(pwd)/logs}"
```

2. Verify environment variables:
```bash
echo $LOG_DIR
echo $LOG_LEVEL
```

3. Check application logs:
```bash
docker logs <container-id>
```

### Log Viewer Not Loading

1. Check if logs route is protected:
```bash
curl -I http://localhost:3033/logs
```

2. Verify you're logged in

3. Check browser console for errors

### Real-Time Streaming Issues

1. Verify WebSocket connection
2. Check Socket.IO compatibility
3. Review browser console

### Large Log Files

1. Enable log rotation
2. Reduce log level
3. Clean old logs
4. Increase disk space

---

## Examples

### Searching for Errors

```bash
# Via web interface
Navigate to /logs → View combined.log → Search "error"

# Via command line
grep -i "error" "${LOG_DIR:-$(pwd)/logs}/combined.log" | tail -n 50

# Via API
curl -X POST http://localhost:3033/logs/api/search \
  -H "Content-Type: application/json" \
  -d '{"category":"application","name":"combined","pattern":"error","lines":50}'
```

### Monitoring Security Events

```bash
# View security log
tail -f "${AUDIT_LOG_DIR:-${LOG_DIR:-$(pwd)/logs}/audit}/security.log"

# Count failed logins
grep "auth.login.failed" "${AUDIT_LOG_DIR:-${LOG_DIR:-$(pwd)/logs}/audit}/audit.log" | wc -l

# Find XSS attempts
grep "security.xss" "${AUDIT_LOG_DIR:-${LOG_DIR:-$(pwd)/logs}/audit}/audit.log" | jq
```

### Analyzing Tunnel Issues

```bash
# View specific tunnel log
tail -f "${LOG_DIR:-$(pwd)/logs}/cloudflared/cloudflared-mytunnel.log"

# Check for connection errors
grep -i "error\|failed" "${LOG_DIR:-$(pwd)/logs}/cloudflared"/*.log
```

---

## Summary

The logging system provides:
- ✅ Centralized log management
- ✅ Web-based log viewer
- ✅ Real-time log streaming
- ✅ Comprehensive audit trail
- ✅ Easy search and filtering
- ✅ Automatic rotation
- ✅ Docker integration
- ✅ Security and compliance

For more information, see:
- [SECURITY.md](./SECURITY.md) - Security and audit logging
- [README.md](./README.md) - General documentation
- [OPTIMIZATIONS.md](./OPTIMIZATIONS.md) - Code optimizations
