export type BookingRequest = {
  offerId: string;
  amountCents: number;
  currency: string;
};

export type BookingResult = {
  bookingId: string;
  status: 'confirmed';
  holdId: string;
  chargeId: string;
};
