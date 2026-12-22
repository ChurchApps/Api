export class Post {
  id?: string;
  churchId?: string;
  title?: string;
  slug?: string;
  excerpt?: string;
  content?: string;
  authorId?: string;
  authorName?: string;
  photoUrl?: string;
  publishDate?: Date;
  category?: string;
  tags?: string;
  // Kept in the postVisibility setting, never in the posts table.
  visibility?: string;
  restricted?: boolean;
}
