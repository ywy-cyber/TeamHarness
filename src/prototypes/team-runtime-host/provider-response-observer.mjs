const unauthorizedError = 'http_401: provider HTTP 401；响应正文未写入日志';

export function observeProviderRejection() {
  let responses = 0;
  let firstStatus;
  let toolStarted = false;
  return {
    response(status) {
      if (++responses === 1) firstStatus = status;
    },
    event({type}) {
      if (type === 'tool_execution_start' || type === 'tool_execution_end') toolStarted = true;
    },
    isUnauthorized(result) {
      return responses === 1 && firstStatus === 401 && !toolStarted &&
        result.status === 'error' && result.error === unauthorizedError;
    },
  };
}
