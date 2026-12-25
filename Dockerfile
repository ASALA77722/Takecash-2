# RavenCash — image de production (Node 22, zéro dépendance à installer)
FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/app/data/data.db
EXPOSE 3000
# La base SQLite vit dans /app/data : montez un volume persistant dessus
# (docker run -v ravencash-data:/app/data ...) et sauvegardez-le régulièrement.
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "server.js"]
