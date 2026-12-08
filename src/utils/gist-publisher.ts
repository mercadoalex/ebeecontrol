/**
 * GitHub Gist Publisher — Uploads forensic reports as Gists so they can be linked from
 * the Dynatrace dashboard.
 *
 * Reports contain pod names, namespaces, process paths and incident details. Gists are
 * created SECRET by default (unlisted: anyone with the link can read them, nobody can
 * find them by browsing). A secret gist is not private. Publish a public one only for
 * demo data, by passing { public: true } explicitly.
 */

export interface GistResult {
  url: string;
  id: string;
}

export interface PublishOptions {
  /** Default false. Public gists are listed on GitHub and indexed by search engines. */
  public?: boolean;
}

/**
 * Creates a GitHub Gist with the given content (secret unless options.public is true).
 * Returns the Gist URL for embedding in the dashboard.
 */
export async function publishToGist(
  title: string,
  content: string,
  token: string,
  options: PublishOptions = {}
): Promise<GistResult> {
  const filename = `${title.replace(/[^a-zA-Z0-9-_]/g, '-')}.md`;

  const response = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/vnd.github+json',
    },
    body: JSON.stringify({
      description: `🐝 eBeeControl Forensic Report — ${title}`,
      public: options.public === true,
      files: {
        [filename]: {
          content: `# 🐝 eBeeControl — Gemini AI Forensic Report\n\n**Generated:** ${new Date().toISOString()}\n\n---\n\n${content}`,
        },
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`GitHub Gist creation failed: ${response.status}`);
  }

  const data = await response.json() as { html_url: string; id: string };
  return { url: data.html_url, id: data.id };
}
