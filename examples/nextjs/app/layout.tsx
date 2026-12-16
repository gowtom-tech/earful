import type { ReactNode } from "react";
import { FeedbackWidget } from "./feedback-widget";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <FeedbackWidget />
      </body>
    </html>
  );
}
