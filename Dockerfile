FROM nginx:stable-alpine

ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1

COPY docker/resolver.conf.template /etc/nginx/templates/resolver.conf.template
COPY docker/default.conf /etc/nginx/conf.d/default.conf
COPY site/ /usr/share/nginx/html/

EXPOSE 80
