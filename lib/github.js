const fs = require('fs')
const path = require('path')

class GitHub {
  constructor({ token, owner, repo, branch, workflowFile }) {
    if (!token) throw new Error('GITHUB_TOKEN belum diisi di config/env.')
    this.token = token
    this.owner = owner
    this.repo = repo
    this.branch = branch || 'main'
    this.workflowFile = workflowFile || 'build-apk.yml'
    this.base = `https://api.github.com/repos/${owner}/${repo}`
  }

  async api(urlPath, options = {}) {
    const res = await fetch(urlPath.startsWith('http') ? urlPath : this.base + urlPath, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {})
      }
    })
    if (options.raw) {
      if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`)
      return Buffer.from(await res.arrayBuffer())
    }
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    if (!res.ok) {
      throw new Error(`GitHub ${res.status}: ${(data && data.message) || text.slice(0, 200)}`)
    }
    return data
  }

  // Pastikan workflow build ada di repo, buat/update bila perlu.
  async ensureWorkflow() {
    const localPath = path.join(__dirname, '..', '.github', 'workflows', this.workflowFile)
    const content = fs.readFileSync(localPath)
    const repoPath = `.github/workflows/${this.workflowFile}`
    let sha
    try {
      const existing = await this.api(`/contents/${repoPath}?ref=${this.branch}`)
      if (Buffer.from(existing.content, 'base64').equals(content)) return
      sha = existing.sha
    } catch (e) {
      if (!/GitHub 404/.test(e.message)) throw e
    }
    await this.api(`/contents/${repoPath}`, {
      method: 'PUT',
      body: JSON.stringify({
        message: 'chore: workflow build APK RevinzaBotz',
        content: content.toString('base64'),
        branch: this.branch,
        ...(sha ? { sha } : {})
      })
    })
  }

  // Push semua file project ke builds/<buildId>/ dalam satu commit.
  async pushProject(buildId, files) {
    const ref = await this.api(`/git/ref/heads/${this.branch}`)
    const headSha = ref.object.sha
    const headCommit = await this.api(`/git/commits/${headSha}`)

    const tree = []
    for (let i = 0; i < files.length; i += 10) {
      const batch = files.slice(i, i + 10)
      const blobs = await Promise.all(batch.map(file => this.api('/git/blobs', {
        method: 'POST',
        body: JSON.stringify({ content: file.content.toString('base64'), encoding: 'base64' })
      })))
      batch.forEach((file, j) => tree.push({
        path: `builds/${buildId}/${file.path}`,
        mode: file.path.endsWith('gradlew') ? '100755' : '100644',
        type: 'blob',
        sha: blobs[j].sha
      }))
    }

    const newTree = await this.api('/git/trees', {
      method: 'POST',
      body: JSON.stringify({ base_tree: headCommit.tree.sha, tree })
    })
    const commit = await this.api('/git/commits', {
      method: 'POST',
      body: JSON.stringify({
        message: `build: project ${buildId} dari RevinzaBotz`,
        tree: newTree.sha,
        parents: [headSha]
      })
    })
    await this.api(`/git/refs/heads/${this.branch}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha })
    })
    return commit.sha
  }

  async dispatchWorkflow(buildId) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.api(`/actions/workflows/${this.workflowFile}/dispatches`, {
      method: 'POST',
      body: JSON.stringify({
        ref: this.branch,
        inputs: { build_id: buildId, project_path: `builds/${buildId}` }
      })
        })
        return
      } catch (e) {
        // Workflow yang baru dibuat kadang belum terdaftar beberapa detik.
        if (!/GitHub (404|422)/.test(e.message) || attempt >= 5) throw e
        await new Promise(r => setTimeout(r, 3000))
      }
    }
  }

  // Polling run workflow sampai selesai, kembalikan run-nya.
  async waitForRun(headSha, { timeoutMs, pollMs, onStatus } = {}) {
    const deadline = Date.now() + (timeoutMs || 30 * 60 * 1000)
    while (Date.now() < deadline) {
      const data = await this.api(
        `/actions/workflows/${this.workflowFile}/runs?branch=${this.branch}&per_page=10`
      )
      const run = (data.workflow_runs || []).find(r => r.head_sha === headSha && r.event === 'workflow_dispatch')
      if (run) {
        if (onStatus) onStatus(run)
        if (run.status === 'completed') {
          if (run.conclusion !== 'success') {
            throw new Error(
              `Build gagal (${run.conclusion}). Cek log: ${run.html_url}`
            )
          }
          return run
        }
      }
      await new Promise(r => setTimeout(r, pollMs || 10000))
    }
    throw new Error('Build timeout, cek tab Actions di repo GitHub.')
  }

  async downloadArtifact(runId, buildId) {
    const data = await this.api(`/actions/runs/${runId}/artifacts`)
    const artifact = (data.artifacts || []).find(a => a.name === `apk-${buildId}`)
    if (!artifact) throw new Error('Artifact APK tidak ditemukan.')
    // Ikuti redirect manual tanpa meneruskan Authorization ke host signed URL.
    const res = await fetch(artifact.archive_download_url, {
      redirect: 'manual',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json' }
    })
    const location = res.headers.get('location')
    if (location) {
      const file = await fetch(location)
      if (!file.ok) throw new Error(`Download artifact gagal (${file.status}).`)
      return Buffer.from(await file.arrayBuffer())
    }
    if (!res.ok) throw new Error(`Download artifact gagal (${res.status}).`)
    return Buffer.from(await res.arrayBuffer())
  }
}

module.exports = { GitHub }
