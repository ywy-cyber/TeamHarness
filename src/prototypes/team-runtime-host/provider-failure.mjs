const rejection = 'http_401: provider HTTP 401；响应正文未写入日志';

export function providerFailureTracker(fetchProvider = fetch) {
  let requests = 0;
  let unauthorized = false;
  let enteredTool = false;
  return {
    async transport(url, options) {
      const attempt = ++requests;
      const response = await fetchProvider(url, options);
      if (attempt === 1 && response.status === 401 && !response.ok) unauthorized = true;
      return response;
    },
    observe(event) {
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') enteredTool = true;
    },
    classify(result) {
      return requests === 1 && unauthorized && !enteredTool && result.status === 'error' && result.error === rejection
        ? 'http_401' : undefined;
    },
  };
}
