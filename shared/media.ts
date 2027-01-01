export const shareBatchSize = 48;
export const photoLimit = 64 * 1024 * 1024;
export type Media = {
  id: string;
  title: string;
  captured?: string;
  kind: "photo" | "video";
  date: string;
  shared: boolean;
  mine: boolean;
  deleting?: boolean;
  preview: boolean;
  direct?: true;
  thumbnailVersion?: string;
};
