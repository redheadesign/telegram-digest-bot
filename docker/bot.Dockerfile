FROM node:24-bookworm-slim
WORKDIR /app/cloud
COPY cloud/package.json cloud/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY cloud/lib/ lib/
COPY cloud/*.sql cloud/main.mjs ./
RUN chmod -R a+rX /app/cloud
USER node
ENV NODE_ENV=production
CMD ["node", "main.mjs"]
