import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import commonjs from "vite-plugin-commonjs";

const GZIP_EXTENSIONS = new Set(['.js', '.css', '.html', '.svg', '.json']);
const GZIP_MIN_BYTES = 1024;

// Write sibling .gz files beside compressible build outputs so the maiden
// backend can serve them directly without per-request compression on norns.
function precompressGzip() {
  let outDir = 'build';
  return {
    name: 'precompress-gzip',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && GZIP_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
            const raw = fs.readFileSync(full);
            if (raw.length <= GZIP_MIN_BYTES) continue;
            const gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_COMPRESSION });
            if (gz.length < raw.length) {
              fs.writeFileSync(`${full}.gz`, gz);
            }
          }
        }
      };
      walk(outDir);
    },
  };
}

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
      precompressGzip(),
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
