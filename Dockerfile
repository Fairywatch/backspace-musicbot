# Image du bot musique Backspace (Linux x86_64 ou ARM 64 bits, ex. Raspberry Pi 4/5 en 64 bits)
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp en binaire autonome (se met à jour tout seul au démarrage du conteneur).
# L'architecture est détectée sur place (Portainer ne transmet pas toujours TARGETARCH).
RUN case "$(uname -m)" in \
      aarch64|arm64) file=yt-dlp_linux_aarch64 ;; \
      x86_64|amd64)  file=yt-dlp_linux ;; \
      *) echo "Architecture $(uname -m) non prise en charge (il faut Linux x86_64 ou ARM 64 bits)"; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}" \
 && chmod 755 /usr/local/bin/yt-dlp \
 && chown node:node /usr/local/bin/yt-dlp

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

USER node
ENV NODE_ENV=production
CMD ["sh", "-c", "yt-dlp -U >/dev/null 2>&1 || echo 'yt-dlp: mise à jour impossible, on continue'; exec node src/index.js"]
