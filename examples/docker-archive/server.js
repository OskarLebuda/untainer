// The application in the image: one page.
const http = require('node:http');

http
  .createServer((req, res) => res.end('hello from an image built here, never pushed\n'))
  .listen(3000);
