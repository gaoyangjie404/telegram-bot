FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-chi-sim && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --omit=dev

COPY bot.mjs lib.mjs features.mjs extras.mjs hot.mjs hotstore.mjs db.mjs subscriptions.mjs deliveries.mjs memory.mjs checkup.mjs chat-history.mjs updates.mjs ./

USER node

CMD ["node", "bot.mjs"]
