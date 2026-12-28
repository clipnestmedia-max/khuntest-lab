import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import {
  getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyC9h49-3J9sMXRJ4Vdp904k62YPJBHREOo",
  authDomain: "khuntest-lab-e5966.firebaseapp.com",
  projectId: "khuntest-lab-e5966",
  storageBucket: "khuntest-lab-e5966.firebasestorage.app",
  messagingSenderId: "916565216779",
  appId: "1:916565216779:web:2cf3a49f14828fd6b1c10e"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

// The admin panel reads every booking and report on each visit. Keeping
// Firestore's cache on disk there lets a return visit paint at once and lets
// the server send only what changed. Other pages stay memory-only, so patient
// data is never left on a patient's or shared phone. session.js clears this
// cache on logout. The SDK falls back to memory if the browser blocks storage.
const isAdminPanel = /\/admin-dashboard(\.html)?$/.test(globalThis.location?.pathname || "");

export const db = isAdminPanel
  ? initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
        cacheSizeBytes: 200 * 1024 * 1024
      })
    })
  : getFirestore(app);
