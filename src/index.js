import { Transloadit } from '@transloadit/node';

const transloadit = new Transloadit({
  authKey: process.env.TRANSLOADIT_KEY || 'YOUR_TRANSLOADIT_KEY',
  authSecret: process.env.TRANSLOADIT_SECRET || 'YOUR_TRANSLOADIT_SECRET',
});

const awsS3BucketName = process.env.AWS_S3_BUCKET_NAME;
const awsRegion = process.env.AWS_REGION;
const awsAccessKeyId = process.env.AWS_ACCESS_KEY_ID;
const awsSecretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;

function driveFileId(shareUrl) {
  const match =
    shareUrl.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
    shareUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);

  if (!match) {
    throw new Error(`Could not extract Google Drive file ID from: ${shareUrl}`);
  }

  return match[1];
}

function toDirectDriveUrl(shareUrl) {
  const fileId = driveFileId(shareUrl);
  return `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`;
}

async function transferDriveFileToS3(driveShareUrl, s3Folder) {
  if (!awsAccessKeyId || !awsSecretAccessKey || !awsS3BucketName || !awsRegion) {
    throw new Error(
      'Missing AWS credentials. Set AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_S3_BUCKET_NAME, and AWS_REGION in .env, then run npm start.'
    );
  }

  const directUrl = toDirectDriveUrl(driveShareUrl);

  const assembly = await transloadit.createAssembly({
    params: {
      steps: {
        imported: {
          robot: '/http/import',
          url: directUrl,
          result: true,
        },
        exported: {
          robot: '/s3/store',
          use: 'imported',
          key: awsAccessKeyId,
          secret: awsSecretAccessKey,
          bucket: awsS3BucketName,
          bucket_region: awsRegion,
          acl: 'bucket-default',
          path: `${s3Folder}/\${file.url_name}`,
          result: true,
        },
      },
    },
    waitForCompletion: true,
  });

  const file = assembly.results?.exported?.[0] ?? assembly.results?.imported?.[0];
  if (!file) {
    throw new Error(`Transfer failed: ${assembly.error || 'No output produced'}`);
  }

  return {
    s3Url: file.ssl_url,
    name: file.name,
    mime: file.mime,
    type: file.type,
    sizeBytes: file.size,
    sizeMb: Number((file.size / (1024 * 1024)).toFixed(2)),
    md5hash: file.md5hash,
    assemblyId: assembly.assembly_id,
  };
}

function driveShareUrlsFromEnv() {
  const raw = process.env.GOOGLE_DRIVE_SHARE_URLS;
  if (!raw?.trim()) {
    throw new Error(
      'Missing GOOGLE_DRIVE_SHARE_URLS. Add the Google Drive share links to .env, then run npm start.'
    );
  }

  return raw
    .split(/[\s,]+/)
    .map((url) => url.trim())
    .filter(Boolean);
}

const driveShareUrls = driveShareUrlsFromEnv();

async function uploadDriveFiles(urls, s3Folder) {
  const startedAt = performance.now();
  const settled = await Promise.allSettled(
    urls.map((url) => transferDriveFileToS3(url, s3Folder))
  );
  const durationSeconds = Number(((performance.now() - startedAt) / 1000).toFixed(2));

  const uploads = [];

  settled.forEach((result, index) => {
    let fileId = urls[index];
    try {
      fileId = driveFileId(urls[index]);
    } catch {
      // Keep the original URL when the id cannot be parsed.
    }

    if (result.status === 'fulfilled') {
      const upload = { driveFileId: fileId, ...result.value };
      uploads.push(upload);
      console.log('Uploaded to S3:', upload);
      return;
    }

    console.error('Upload failed:', {
      driveFileId: fileId,
      error: result.reason?.message || String(result.reason),
    });
  });

  const totalSizeMb = Number(
    uploads.reduce((sum, upload) => sum + upload.sizeMb, 0).toFixed(2)
  );

  const summary = {
    succeeded: uploads.length,
    failed: settled.length - uploads.length,
    totalSizeMb,
    durationSeconds,
  };

  console.log('Summary:', summary);
  return summary;
}

uploadDriveFiles(driveShareUrls, 'test-uploads').catch(console.error);