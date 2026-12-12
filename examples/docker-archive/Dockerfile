# An image of your own: a Node.js server on the official image. Built with Docker, saved to a file
# and turned into a micro-image from that file, without a registry (see README.md).
FROM node:24-alpine
WORKDIR /app
COPY server.js .
USER node
EXPOSE 3000
CMD ["node", "server.js"]
