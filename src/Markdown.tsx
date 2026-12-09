import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";

export function Markdown({ text }: { text: string }) {
  return <div className="markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
      h1: ({ children }) => <h3>{children}</h3>,
      h2: ({ children }) => <h4>{children}</h4>,
      h3: ({ children }) => <h5>{children}</h5>,
      h4: ({ children }) => <h6>{children}</h6>,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} onClick={event => { event.preventDefault(); void openUrl(href).catch(console.warn); }}>{children}</a>
        : <>{children}</>,
      img: ({ alt }) => <>{alt}</>,
    }}>{text}</ReactMarkdown>
  </div>;
}
