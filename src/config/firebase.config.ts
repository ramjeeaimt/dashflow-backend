import * as admin from 'firebase-admin';

// All Firebase Credentials
export const FIREBASE_CONFIG = {
    projectId: 'dash-flow-8a6dd',
    apiKey: 'AIzaSyBh-iPDjfgl7_yan7nOZQK-6YOJNx22aiY',
    authDomain: 'dash-flow-8a6dd.firebaseapp.com',
    storageBucket: 'dash-flow-8a6dd.firebasestorage.app',
    messagingSenderId: '1077355823086',
    appId: '1:1077355823086:web:8ac50a1e536e7b27f958ff',
    
    // Admin service account: only from the server's environment, never in code.
    // FIREBASE_PRIVATE_KEY may keep its line breaks as "\n".
    get clientEmail() {
        return process.env.FIREBASE_CLIENT_EMAIL || '';
    },
    get privateKey() {
        return process.env.FIREBASE_PRIVATE_KEY || '';
    },
};

/**
 * Initialised on first use, not at import: Nest loads .env (ConfigModule)
 * after this file is imported, so the key would not be there yet.
 */
function ensureApp() {
    if (admin.apps.length) return;
    if (FIREBASE_CONFIG.clientEmail && FIREBASE_CONFIG.privateKey) {
        admin.initializeApp({
            credential: admin.credential.cert({
                projectId: FIREBASE_CONFIG.projectId,
                clientEmail: FIREBASE_CONFIG.clientEmail,
                privateKey: FIREBASE_CONFIG.privateKey.replace(/\\n/g, '\n'),
            }),
        });
        console.log('[Firebase] Admin initialized with credentials successfully');
    } else {
        admin.initializeApp({ projectId: FIREBASE_CONFIG.projectId });
        console.warn('[Firebase] FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY not set: push and Firestore will fail.');
    }
}

/** Same object the SDK returns, created the first time it is touched. */
function lazy<T extends object>(make: () => T): T {
    let real: T | undefined;
    return new Proxy({} as T, {
        get(_target, prop) {
            if (!real) {
                ensureApp();
                real = make();
            }
            const value = (real as any)[prop];
            return typeof value === 'function' ? value.bind(real) : value;
        },
    });
}

export const firebaseAdmin = admin;
export const firestore = lazy(() => admin.firestore());
export const messaging = lazy(() => admin.messaging());
