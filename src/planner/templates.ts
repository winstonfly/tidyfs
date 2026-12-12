import { defaultRuleSetTemplate } from './rules.js';

export type TemplateName = 'general' | 'mac-downloads' | 'photo' | 'invoice' | 'media';

const TEMPLATES: Record<TemplateName, string> = {
  general: defaultRuleSetTemplate(),

  'mac-downloads': `# tidyfs template: mac-downloads (0 tokens)
version: 1
pack: general

options:
  top_level_only: true
  dedup_sha1: true
  ignore:
    - "*.crdownload"
    - "*.part"
    - "*.download"

rules:
  - name: Screenshots
    match:
      glob: "Screenshot*"
      ext: [".png", ".jpg", ".jpeg", ".webp"]
    action: move
    to: "/Images/Screenshots"

  - name: Screen Recordings
    match:
      glob: "ScreenRecording*"
      ext: [".mp4", ".mov"]
    action: move
    to: "/Videos/Recordings"

  - name: Developer Keys & Certificates
    match:
      ext: [".p8", ".p12", ".cer", ".pem", ".mobileprovision"]
    action: move
    to: "/Developer/Certs"

  - name: Scripts & Configs
    match:
      ext: [".py", ".sh", ".yaml", ".yml", ".json", ".toml"]
    action: move
    to: "/Developer/Scripts"

  - name: Torrents
    match:
      ext: [".torrent"]
    action: move
    to: "/Torrents"

  - name: Office Docs
    match:
      ext: [".doc", ".docx", ".pdf", ".pages", ".rtf"]
    action: move
    to: "/Documents/Docs"

  - name: Spreadsheets & Slides
    match:
      ext: [".xls", ".xlsx", ".csv", ".ppt", ".pptx", ".key", ".numbers"]
    action: move
    to: "/Documents/SheetsAndSlides"

  - name: Notes
    match:
      ext: [".md", ".txt", ".log"]
    action: move
    to: "/Documents/Notes"

  - name: Images
    match:
      ext: [".jpg", ".jpeg", ".png", ".heic", ".webp", ".gif", ".svg"]
    action: move
    to: "/Images"

  - name: Videos
    match:
      ext: [".mkv", ".mp4", ".mov", ".avi", ".ts", ".m2ts"]
    action: move
    to: "/Videos"

  - name: Archives
    match:
      ext: [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar"]
    action: move
    to: "/Archives"

  - name: macOS Installers
    match:
      ext: [".dmg", ".pkg"]
    action: move
    to: "/Installers"
`,

  photo: `# tidyfs template: photo & RAW studio workflow (0 tokens)
version: 1
pack: general

options:
  top_level_only: true
  dedup_sha1: true

rules:
  - name: Camera RAW Negatives
    match:
      ext: [".arw", ".cr2", ".cr3", ".nef", ".raf", ".dng", ".orf", ".rw2"]
    action: move
    to: "/RAW"

  - name: Edited Exports (JPG / HEIC / PNG)
    match:
      ext: [".jpg", ".jpeg", ".heic", ".png", ".tif", ".tiff"]
    action: move
    to: "/Exports"

  - name: Camera Video Clips
    match:
      ext: [".mov", ".mp4", ".mts"]
    action: move
    to: "/Clips"

  - name: Sidecar Metadata (XMP / AAE)
    match:
      ext: [".xmp", ".aae"]
    action: move
    to: "/RAW/Sidecars"
`,

  invoice: `# tidyfs template: finance & invoices (0 tokens)
version: 1
pack: general

options:
  top_level_only: true
  dedup_sha1: true

rules:
  - name: Invoices & Receipts (CN / EN)
    match:
      ext: [".pdf", ".ofd", ".xml", ".png", ".jpg"]
      name_contains: ["发票", "报销", "收据", "invoice", "receipt", "billing"]
    action: move
    to: "/Finance/Invoices"

  - name: Contracts & Agreements
    match:
      ext: [".pdf", ".doc", ".docx"]
      name_contains: ["合同", "协议", "contract", "agreement"]
    action: move
    to: "/Finance/Contracts"

  - name: Financial Spreadsheets
    match:
      ext: [".xls", ".xlsx", ".csv"]
    action: move
    to: "/Finance/Spreadsheets"
`,

  media: `# tidyfs template: media library staging (0 tokens)
version: 1
pack: media

options:
  top_level_only: false
  dedup_sha1: false
  fallback_pack: true
  ignore:
    - "*.part"
    - "*.!qB"

rules:
  - name: Torrents Archive
    match:
      ext: [".torrent"]
    action: move
    to: "/_Torrents"
`,
};

export function listTemplateNames(): TemplateName[] {
  return Object.keys(TEMPLATES) as TemplateName[];
}

export function getRuleTemplate(name: string): string {
  const key = name.trim().toLowerCase() as TemplateName;
  const tpl = TEMPLATES[key];
  if (!tpl) {
    throw new Error(`Unknown template "${name}". Available: ${listTemplateNames().join(', ')}`);
  }
  return tpl;
}
