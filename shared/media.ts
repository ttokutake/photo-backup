export type Media = {
  id: string;
  title: string;
  kind: "photo" | "video";
  date: string;
  shared: boolean;
  mine: boolean;
  preview: boolean;
  thumbnailVersion?: string;
};
