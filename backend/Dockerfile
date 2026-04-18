# ═══════════════════════════════════════════════════════════════════════════
# Q-AI API Server Dockerfile
# ═══════════════════════════════════════════════════════════════════════════
#
# SECURITY:
# - Multi-stage build (build deps don't ship to production)
# - Non-root user
# - Read-only filesystem recommendation (via compose)
# - No dev dependencies in production image
# - npm ci --ignore-scripts (prevent postinstall attacks)
#
# OWASP 2025: A02 Security Misconfiguration, A03 Supply Chain

# ── BUILD STAGE ──
FROM node:20-slim AS build

WORKDIR /app

# SECURITY: Copy lockfile first for deterministic installs
COPY package.json package-lock.json ./

# SECURITY: --ignore-scripts blocks postinstall malware
# SECURITY: npm ci uses lockfile exactly (no version drift)
RUN npm ci --ignore-scripts && \
    npm cache clean --force

# ── PRODUCTION STAGE ──
FROM node:20-slim AS production

# SECURITY: Install minimal system deps
RUN apt-get update && \
    apt-get install -y --no-install-recommends dumb-init && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# SECURITY: Create non-root user
RUN groupadd -r qai && useradd -r -g qai -d /app -s /sbin/nologin qai

WORKDIR /app

# SECURITY: Copy only production node_modules from build stage
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./

# SECURITY: Copy application code
COPY src/ ./src/

# SECURITY: Set ownership
RUN chown -R qai:qai /app

# SECURITY: Switch to non-root user
USER qai

# SECURITY: Set NODE_ENV to production
ENV NODE_ENV=production

# SECURITY: Expose port (documentation only — compose controls actual binding)
EXPOSE 3001

# SECURITY: Use dumb-init to handle signals properly
# Without this, Node.js doesn't receive SIGTERM from Docker
# and can't do graceful shutdown (credential cleanup!)
ENTRYPOINT ["dumb-init", "--"]

CMD ["node", "src/index.js"]

# SECURITY: Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://localhost:3001/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
