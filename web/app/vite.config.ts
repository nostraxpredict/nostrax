// `npm run dev` shows the page with live data of the public beta; set API to use another server.
const api = process.env.API || "https://beta-app-production-cf44cd55.up.railway.app";
export default {
  base: "/",
  build: { chunkSizeWarningLimit: 6000 },
  server: { proxy: { "/api": { target: api, changeOrigin: true } } },
};
