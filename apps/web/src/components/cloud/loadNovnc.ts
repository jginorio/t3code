/** Loaded on first use, so noVNC stays out of the main bundle. */
export const loadNovnc = () => import("@novnc/novnc");
