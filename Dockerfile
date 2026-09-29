FROM nginx:stable-alpine

RUN apk add --no-cache nodejs tini tzdata su-exec

ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    TZ=Europe/Berlin \
    PICHUNTER_PHOTOS=/photos \
    PICHUNTER_CONFIG=/config \
    PICHUNTER_SITE=/usr/share/nginx/html

COPY docker/resolver.conf.template /etc/nginx/templates/resolver.conf.template
COPY docker/default.conf /etc/nginx/conf.d/default.conf
COPY docker/start.sh /usr/local/bin/pichunter-start
COPY server/ /opt/pichunter/server/
COPY site/ /usr/share/nginx/html/

EXPOSE 80

ENTRYPOINT ["/sbin/tini", "-g", "--", "pichunter-start"]
CMD ["nginx", "-g", "daemon off;"]
