# postgres:17-alpine with the benchmark's setting as its own: c2w --to-js takes no environment
FROM postgres:17-alpine
ENV POSTGRES_HOST_AUTH_METHOD=trust
