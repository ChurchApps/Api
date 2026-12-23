import { Form, Answer, Question } from "./index.js";

export class FormSubmission {
  public id?: string;
  public churchId?: string;
  public formId?: string;
  public contentType?: string;
  public contentId?: string;
  public submissionDate?: Date;
  public submittedBy?: string;
  public revisionDate?: Date;
  public revisedBy?: string;

  public form?: Form;
  public questions?: Question[];
  public answers?: Answer[];
  // Read only: who the submission is about (person forms) or from.
  public personName?: string | null;
}
