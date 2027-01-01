import axios from 'axios';

export const config = {
  baseURL: null,
  // Without this, axios waits forever (default timeout 0). A request still in
  // flight when the network switches (e.g. Wi-Fi <-> cellular) then never
  // settles, which freezes the whole monitoring sync loop — the foreground-
  // service notification sticks at the last form's progress and can't be
  // dismissed. A finite timeout turns that hang into a recoverable error.
  // ponytail: 30s blanket timeout; split per-endpoint only if a slow upload needs longer.
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
};

const API = () => {
  const getConfig = () => {
    let current = config;
    if (api.baseURL) {
      current = {
        ...config,
        baseURL: api.baseURL,
      };
    }
    return api?.token
      ? {
          ...current,
          headers: { ...config.headers, Authorization: `Bearer ${api.token}` },
        }
      : current;
  };
  return {
    get: (url, params = {}) => axios({ url, ...getConfig(), ...params }),
    post: (url, data, params = {}) =>
      axios({
        url,
        method: 'POST',
        data,
        ...getConfig(),
        ...params,
        headers: {
          ...getConfig().headers,
          ...params?.headers,
        },
      }),
    put: (url, data, params) => axios({ url, method: 'PUT', data, ...getConfig(), ...params }),
    patch: (url, data, params) => axios({ url, method: 'PATCH', data, ...getConfig(), ...params }),
    delete: (url) => axios({ url, method: 'DELETE', ...getConfig() }),
    setToken: (token) => {
      api.token = token;
    },
    setServerURL: (serverURL) => {
      api.baseURL = serverURL;
    },
    getConfig,
  };
};

const api = API();

export default api;
