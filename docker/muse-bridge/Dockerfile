FROM mcr.microsoft.com/playwright:v1.52.0-noble

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb \
      x11vnc \
      novnc \
      websockify \
      fluxbox \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY selectors.json ui-parser.js novnc-gate.js page-guards.js auto-renew.js server.js ./

USER pwuser

ENV NODE_ENV=production \
    MUSE_BRIDGE_HOST=127.0.0.1 \
    MUSE_BRIDGE_PORT=3461 \
    MUSE_NOVNC_PORT=6081 \
    MUSE_GLUETUN_CONTROL_URL=http://127.0.0.1:8000 \
    NOVNC_WEB_ROOT=/usr/share/novnc

EXPOSE 3461 6081
CMD ["node", "server.js"]
