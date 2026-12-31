export type Media = {
  id: string;
  title: string;
  captured?: string;
  kind: "photo" | "video";
  date: string;
  shared: boolean;
  mine: boolean;
  preview: boolean;
  thumbnailVersion?: string;
};
