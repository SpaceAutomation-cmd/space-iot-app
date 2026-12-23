# Space Automation SCADA web HMI (SpaceIoT): production container.
#
#   docker build -t spaceiot-scada-web \
#     --build-arg VITE_SCADA_ENGINE_URL=http://192.168.1.20:8080 \
#     --build-arg VITE_SPACEIOT_CORE_URL= \
#     ./space-automation-scada/web
#
# VITE_* values are compiled into the public bundle at build time (origins only, never secrets).
# Stage 1 builds with Node 22; stage 2 serves dist/ from nginx:alpine as the unprivileged nginx user.

# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Required: the SCADA Engine origin the browser talks to (see .env.production.example).
ARG VITE_SCADA_ENGINE_URL
# Optional: SpaceIoT Core origin for "Sign in"; empty = paste-token mode only.
ARG VITE_SPACEIOT_CORE_URL=""
RUN test -n "$VITE_SCADA_ENGINE_URL" || (echo "VITE_SCADA_ENGINE_URL build arg is required" >&2 && exit 1)
ENV VITE_SCADA_ENGINE_URL=$VITE_SCADA_ENGINE_URL \
    VITE_SPACEIOT_CORE_URL=$VITE_SPACEIOT_CORE_URL
RUN npm run build

# ---- serve ----
FROM nginx:alpine AS runtime
# Own config only (no default.conf); writable paths for the non-root user.
RUN rm -f /etc/nginx/conf.d/default.conf \
 && mkdir -p /tmp/client_temp /tmp/proxy_temp /tmp/fastcgi_temp /tmp/uwsgi_temp /tmp/scgi_temp \
 && chown -R nginx:nginx /tmp/client_temp /tmp/proxy_temp /tmp/fastcgi_temp /tmp/uwsgi_temp /tmp/scgi_temp /var/cache/nginx /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf
COPY --from=build --chown=nginx:nginx /app/dist /usr/share/nginx/html
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["nginx", "-g", "daemon off;"]
