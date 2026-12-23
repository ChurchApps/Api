export class DeliveryLog {
  public id?: string;
  public churchId?: string;
  public personId?: string;
  public contentType?: string;
  public contentId?: string;
  public deliveryMethod?: string;
  public success?: boolean | null; // null while a group send still has to reach this person
  public errorMessage?: string;
  public deliveryAddress?: string;
  public attemptTime?: Date;
}
