FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY index.js ./
COPY legacy-preview.jpg ./

ENV NODE_ENV=production
CMD ["node", "index.js"]
