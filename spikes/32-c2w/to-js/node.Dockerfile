# node:24-alpine with the benchmark's command as its own: c2w --to-js runs the image's command
FROM node:24-alpine
CMD ["node", "-e", "console.log(process.version)"]
