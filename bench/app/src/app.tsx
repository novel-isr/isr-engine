/**
 * Bench app —— minimal Server Component routing
 *
 * Routes:
 *   /           Home (ISR)       exercises HIT/MISS/STALE + cacheTag
 *   /about      About (SSG)      exercises express.static SSG path
 *   /books/:id  Book (ISR)       exercises dynamic params + tag-based invalidation
 *   /api/health Health (SSR)     exercises uncached path
 *
 * /report uses a local CMS fixture. Other routes use inline data to measure engine middleware,
 * not network jitter.
 */
import { Catalog } from './Catalog';
import { cacheTag } from 'isr-engine/rsc';

export interface AppProps {
  url: URL;
}

const ITEM_BODY =
  'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod ' +
  'tempor incididunt ut labore et dolore magna aliqua.';

const ITEMS = Array.from({ length: 20 }, (_, i) => ({
  id: i + 1,
  title: 'Item ' + (i + 1),
  body: ITEM_BODY,
}));

function Home() {
  cacheTag('items');
  return (
    <main>
      <h1>Bench Home</h1>
      <ul>
        {ITEMS.map(item => (
          <li key={item.id}>
            <strong>{item.title}</strong>: {item.body}
          </li>
        ))}
      </ul>
    </main>
  );
}

function About() {
  return (
    <main>
      <h1>Bench About (SSG)</h1>
    </main>
  );
}

function BookPage(props: { id: string }) {
  cacheTag('books', 'book:' + props.id);
  return (
    <main>
      <h1>Book {props.id}</h1>
    </main>
  );
}

function HealthPage() {
  return (
    <main>
      <pre>{JSON.stringify({ status: 'ok' })}</pre>
    </main>
  );
}

async function Report() {
  const port = Number(process.env.BENCH_CMS_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Missing bench CMS');
  const response = await fetch('http://127.0.0.1:' + port + '/content', {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('CMS failed');
  const { messages, articles } = (await response.json()) as {
    messages: Record<string, string>;
    articles: Array<{ title: string; summary: string }>;
  };
  return (
    <main>
      <h1>Bench report</h1>
      <Catalog messages={messages} />
      {articles.map(article => (
        <article key={article.title}>
          <h2>{article.title}</h2>
          <p>{article.summary}</p>
        </article>
      ))}
    </main>
  );
}

function NotFound() {
  return (
    <main>
      <h1>404</h1>
    </main>
  );
}

export function App({ url }: AppProps) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/report') return <Report />;
  if (path === '/') return <Home />;
  if (path === '/about') return <About />;
  if (path === '/api/health') return <HealthPage />;
  const m = path.match(/^\/books\/([^/]+)$/);
  if (m) return <BookPage id={m[1]} />;
  return <NotFound />;
}
