export const shareBatchSize = 48;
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
  thumbnailVersion?: string;
};
