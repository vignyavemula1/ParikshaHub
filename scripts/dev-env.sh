# Local (non-Docker) development environment: sources the same variables compose sets.
export PG_HOST=localhost PG_USER=parikshahub PG_PASSWORD=parikshahub
export RABBIT_URL=amqp://guest:guest@localhost:5672 REDIS_URL=redis://localhost:6379
export S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY=minioadmin S3_SECRET_KEY=minioadmin
export ALLOW_RESET=true LOG_LEVEL=info
