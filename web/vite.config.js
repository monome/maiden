import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import commonjs from "vite-plugin-commonjs";

const getProxyConfig = (targetURL) => {
  if (targetURL != null) {
    return {
      target: targetURL,
      changeOrigin: true,
      configure: (proxy, options) => {
      }
    }
  } else {
    return {
      target: 'http://localhost:5000',
      changeOrigin: false,
      configure: (proxy, options) => {
      }
    }
  }
}

const getReplJSONProxyConfig = (targetURL) => {
  if (targetURL != null) {
    const targetParsed = new URL(targetURL);
    return {
      // subsitute proxied server URL in websocket endpoints for REPLs
      target: targetURL,
      changeOrigin: true,
      selfHandleResponse: true,
      configure: (proxy, options) => {
        proxy.on("proxyRes", (proxyRes, req, res) => {
          var body = [];
          proxyRes.on("data", (chunk) => {
            body.push(chunk);
          });
          proxyRes.on("end", () => {
            const newBody = Buffer.concat(body).toString()
              .replaceAll("maiden_app_location", targetParsed.hostname);
            res.end(newBody);
          });
        });
      }
    }
  } else {
    return {
      target: 'http://localhost:5000',
      changeOrigin: false,
      configure: (proxy, options) => {
      }
    }
  }
}

export default defineConfig(({ mode }) => {

  const maiden_env = loadEnv(mode, process.cwd(), "MAIDEN_");
  const baseProxyConfig = getProxyConfig(maiden_env.MAIDEN_PROXY);

  return {
    plugins: [
      react(),
      commonjs(),
    ],
    // monaco-emacs (and monaco-vim) import bare 'monaco-editor', whose package
    // entry (editor.main.js) side-effect-imports every built-in language
    // grammar plus the CSS, HTML, and TypeScript language services. Aliasing it
    // to editor.api keeps the build to only the languages explicitly imported
    // in src/monaco-setup.js.
    //
    // Exact-match regex here is critical because a string alias acts as a
    // prefix and would also rewrite deep 'monaco-editor/esm/...' imports used
    // by monaco-setup and monaco-vim.
    resolve: {
      alias: [
        { find: /^monaco-editor$/, replacement: 'monaco-editor/esm/vs/editor/editor.api' },
      ],
    },
    base: "/maiden/",
    build: {
      outDir: 'build',
      // Monaco is intentionally bundled eagerly into index-*.js (~4.1 MB) rather
      // than lazy-loaded, so opening the first file does not stall waiting on
      // deferred editor chunks. Set the limit just above that bundle size.
      chunkSizeWarningLimit: 4200,
    },
    server: {
      port: 5001,
      proxy: {
        '/api': baseProxyConfig,
        '/doc':  baseProxyConfig,
        '/maiden/repl-endpoints.json': getReplJSONProxyConfig(maiden_env.MAIDEN_PROXY)
      }
    },
    test: {
      globals: true,
      environment: 'jsdom'
    },
    commonjsOptions: {
      transformMixedEsModules: true
    }
  }
});
