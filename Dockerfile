FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 TWIGGY_DB=/var/lib/twiggy/twiggy.sqlite
COPY package*.json ./
RUN npm ci --omit=dev && install -d -o node -g node /var/lib/twiggy
COPY src/ src/
COPY public/ public/
COPY data/twiggy_genie_v1/*.json data/twiggy_genie_v1/
USER node
EXPOSE 3000
VOLUME ["/var/lib/twiggy"]
CMD ["node", "src/server.mjs"]
