FROM nginx:stable-alpine

RUN apk add --no-cache nodejs tini tzdata su-exec ffmpeg

ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    TZ=Europe/Berlin \
    REFHUNTER_CONFIG=/config \
    REFHUNTER_NOFV=/nofv \
    REFHUNTER_SITE=/usr/share/nginx/html

COPY docker/resolver.conf.template /etc/nginx/templates/resolver.conf.template
COPY docker/default.conf /etc/nginx/conf.d/default.conf
COPY docker/start.sh /usr/local/bin/refhunter-start
COPY server/ /opt/refhunter/server/
COPY site/ /usr/share/nginx/html/

EXPOSE 80

ENTRYPOINT ["/sbin/tini", "-g", "--", "refhunter-start"]
CMD ["nginx", "-g", "daemon off;"]
