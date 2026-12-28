FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
        curl \
        ffmpeg \
        python3 \
        python3-pip \
        ca-certificates \
    && python3 -m pip install \
        --break-system-packages \
        --no-cache-dir \
        --upgrade \
        yt-dlp \
    && curl --version | head -n 1 \
    && yt-dlp --version \
    && ffmpeg -version \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install

COPY . .
RUN npm run build

RUN mkdir -p /data/downloads /data/state

ENV NODE_ENV=production
ENV DOWNLOAD_DIR=/data/downloads
ENV STATE_DIR=/data/state
ENV PORT=10000

EXPOSE 10000

CMD ["npx", "tsx", "server.ts"]
