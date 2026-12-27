// @ts-check
// An SVG decoded as an image cannot use the page's fonts. Keep both faces
// in one lazy module so the browser caches them across share requests.
import medium from "@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf";
import bold from "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf";

const face = (weight, data) =>
  `@font-face{font-family:Inter;font-weight:${weight};src:url(data:font/ttf;base64,${data}) format("truetype")}`;

export const fontCss = face(500, medium) + face(700, bold);
