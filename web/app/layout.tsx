import "./globals.css";
import { I18nProvider } from "./i18n/provider";
export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body><I18nProvider>{children}</I18nProvider></body>
    </html>
  );
}
