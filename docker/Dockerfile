FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
LABEL maintainer="Tomasz"
LABEL org.opencontainers.image.source="https://github.com/tomaasz/agent-lb"
LABEL org.opencontainers.image.description="Universal Multi-Account Load Balancer, Quota Rotator & Web Dashboard for Claude Code & OpenAI Codex"

WORKDIR /app

# Install tools used by setup scripts and repository verification
RUN apk upgrade --no-cache && apk add --no-cache bash curl git python3 py3-bcrypt

# Copy package descriptors first for caching
COPY package.json package-lock.json ./

# Install production dependencies (zero external runtime dependencies by default)
RUN npm ci --omit=dev \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
        /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Copy application files
COPY src/ ./src/
COPY setup/ ./setup/
COPY clients/ ./clients/
COPY LICENSE README.md ./

# Set environment defaults
ENV NODE_ENV=production
ENV AGENT_LB_PORT=3456
ENV AGENT_LB_BIND=0.0.0.0
ENV AGENT_LB_CONFIG=/data/agent-lb.json
ENV CLAUDE_LB_PORT=3456
ENV CLAUDE_LB_CONFIG=/data/agent-lb.json
ENV AGENT_LB_DISABLE_AUTOUPDATE=1
ENV HOME=/data

# Create data directory for config and persistent state
RUN mkdir -p /data && chown -R node:node /app /data

VOLUME ["/data"]

EXPOSE 3456

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node --input-type=module -e 'import {existsSync,readFileSync} from "node:fs"; const p=process.env.AGENT_LB_CONFIG||"/data/agent-lb.json"; if(!existsSync(p)) process.exit(1); const c=JSON.parse(readFileSync(p,"utf8")); const port=process.env.AGENT_LB_PORT||c?.proxy?.port||3456; const r=await fetch("http://127.0.0.1:"+port+"/ready",{headers:{"x-api-key":c?.proxy?.apiKey||""},signal:AbortSignal.timeout(4000)}); process.exit(r.ok?0:1)'

ENTRYPOINT ["node", "src/index.js"]
CMD ["headless"]

